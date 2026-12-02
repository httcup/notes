// /api/blog —— 把「随手笔记」里的一篇笔记发布到静态博客仓库
//
//   GET  /api/blog           （需登录）→ { configured, repo, branch, allowed }
//   POST /api/blog           （需登录）
//        body { noteId, title, body, category, tags, date, summary, slug }
//        date / summary 选填：date 传 YYYY-MM-DD 可补发旧笔记，summary 留空则自动截正文
//        → 在 posts/<slug>.md 写入带 front matter 的 Markdown
//
// 需要的环境变量（Cloudflare Pages → Settings → Environment variables）：
//   GH_TOKEN   必填。GitHub 细粒度令牌，只给 httcup/pro 的 Contents: Read and write
//   GH_REPO    可选，默认 httcup/pro
//   GH_BRANCH  可选，默认 main
//   BLOG_ALLOW 可选，允许发布的账号（uid 或账号名，逗号分隔）；不填则只允许主人账号
//
// 为什么在服务端做：令牌不能落到浏览器里；顺带把相对图片地址补成绝对地址。

import { json, preflight, currentUser, adminUid } from '../_lib.js';

const MAX_BODY = 400000;
const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');

function repoOf(env) {
  return str(env.GH_REPO, 80).trim() || 'httcup/pro';
}
function branchOf(env) {
  return str(env.GH_BRANCH, 40).trim() || 'main';
}

async function sha256(s) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return Array.from(new Uint8Array(d)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

// UTF-8 → base64（Workers 里 btoa 只吃 latin1，必须先转字节）
function b64utf8(s) {
  const bytes = new TextEncoder().encode(s);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

function yamlValue(s) {
  const v = String(s == null ? '' : s).replace(/[\r\n]+/g, ' ').trim();
  return /[:#\[\]{}&*!|>'"%@`,]/.test(v) ? '"' + v.replace(/"/g, '\\"') + '"' : v;
}

// 标题 → 链接后缀：保留中英文和数字，其余折成短横线
function slugFromTitle(title) {
  return String(title || '')
    .toLowerCase()
    .replace(/[^\w\u4e00-\u9fa5]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24)
    .replace(/-+$/, '');
}

function plainText(md) {
  return String(md || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/<[^>]+>/g, ' ')
    .replace(/[`*_>~#|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function makeSummary(md) {
  for (const block of String(md || '').split(/\n\s*\n/)) {
    const b = block.trim();
    if (!b || /^(#{1,6}\s|---|!|>|\||[-*+]\s|\d+[.)]\s)/.test(b)) continue;
    const t = plainText(b);
    if (t.length >= 8) return t.slice(0, 90) + (t.length > 90 ? '…' : '');
  }
  return '';
}

// 笔记里的图片可能是 /api/media/... 这类站内相对地址，博客域名下会 404
function absolutize(md, origin) {
  return String(md || '').replace(/(\]\()(\/[^)\s]+)/g, (m, a, p) => a + origin + p);
}

function buildMarkdown({ title, body, category, tags, date, summary, origin }) {
  const fm = [
    '---',
    'title: ' + yamlValue(title),
    'date: ' + date,
    'category: ' + yamlValue(category || '随笔'),
    'tags: [' + (tags || []).map(yamlValue).join(', ') + ']',
    'summary: ' + yamlValue(summary || makeSummary(body))
  ];
  fm.push('---', '');

  let content = absolutize(body, origin).trim();
  // 正文开头如果又是一级标题（跟 title 重复），去掉，避免页面上标题出现两次
  const h1 = /^#\s+(.+?)\s*$/m.exec(content);
  if (h1 && h1.index === 0 && h1[1].trim() === title.trim()) {
    content = content.slice(h1[0].length).replace(/^\n+/, '');
  }
  return fm.join('\n') + '\n' + content + '\n';
}

async function gh(env, path, init) {
  const res = await fetch('https://api.github.com/repos/' + repoOf(env) + path, {
    ...init,
    headers: {
      authorization: 'Bearer ' + env.GH_TOKEN,
      accept: 'application/vnd.github+json',
      'user-agent': 'notes-blog-publisher',
      'content-type': 'application/json',
      ...(init && init.headers)
    }
  });
  return res;
}

export async function onRequest({ request, env }) {
  if (request.method === 'OPTIONS') return preflight();

  const user = await currentUser(request, env);
  if (!user) return json({ error: '请先登录' }, 401);

  const uid = String(user.uid || '').toLowerCase();
  const allow = String(env.BLOG_ALLOW || '').split(/[,，\s]+/).filter(Boolean).map((s) => s.toLowerCase());
  const allowed = allow.length
    ? allow.includes(uid) || allow.includes(String(user.name || '').toLowerCase())
    : uid === String(adminUid(env)).toLowerCase();

  if (request.method === 'GET') {
    return json({
      configured: !!env.GH_TOKEN,
      repo: repoOf(env),
      branch: branchOf(env),
      allowed
    });
  }

  if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405);
  if (!env.GH_TOKEN) return json({ error: '还没配置 GH_TOKEN（Cloudflare Pages 环境变量）' }, 503);
  if (!allowed) return json({ error: '这个账号没有发布权限' }, 403);

  let data = {};
  try { data = await request.json(); } catch (e) {}
  const noteId = str(data.noteId, 80);
  const title = str(data.title, 200).trim();
  const body = str(data.body, MAX_BODY).trim();
  if (!title) return json({ error: '缺少标题' }, 400);
  if (!body) return json({ error: '正文是空的' }, 400);

  const now = new Date(Date.now() + 8 * 3600e3); // 北京时间
  const today = now.toISOString().slice(0, 10);
  // 发布日期可选：传了合法日期就用它（补发旧笔记时用），否则用今天
  let date = str(data.date, 20).trim().replace(/\//g, '-');
  if (!/^\d{4}-\d{1,2}-\d{1,2}$/.test(date)) {
    date = today;
  } else {
    const [y, m, d] = date.split('-');
    const pad = (v) => String(v).padStart(2, '0');
    const guess = y + '-' + pad(m) + '-' + pad(d);
    date = isNaN(new Date(guess + 'T00:00:00Z').getTime()) ? today : guess;
  }
  // 摘要可选：留空则自动截取正文开头
  const summary = str(data.summary, 300).trim().replace(/\s+/g, ' ');
  const tags = String(data.tags == null ? '' : data.tags)
    .split(/[,，、#\s]+/).map((s) => s.trim()).filter(Boolean).slice(0, 8);
  const category = str(data.category, 40).trim();

  let slug = str(data.slug, 80).trim().replace(/^\/+|\/+$/g, '').replace(/[^\w\u4e00-\u9fa5-]/g, '-').replace(/-+/g, '-');
  if (!slug) {
    const base = slugFromTitle(title) || 'note-' + (await sha256(title + noteId)).slice(0, 6);
    slug = date + '-' + base;
  }
  const path = 'posts/' + slug + '.md';
  const origin = new URL(request.url).origin;
  const markdown = buildMarkdown({ title, body, category, tags, date, summary, origin });

  try {
    // 已存在就带上 sha 做更新
    let sha;
    const head = await gh(env, '/contents/' + encodeURI(path) + '?ref=' + encodeURIComponent(branchOf(env)), { method: 'GET' });
    if (head.ok) {
      const j = await head.json();
      sha = j && j.sha;
    } else if (head.status !== 404) {
      const t = await head.text();
      return json({ ok: false, error: '读仓库失败（' + head.status + '）：' + t.slice(0, 200) });
    }

    const put = await gh(env, '/contents/' + encodeURI(path), {
      method: 'PUT',
      body: JSON.stringify({
        message: (sha ? 'post: 更新《' : 'post: 发布《') + title + '》（来自随手笔记）',
        content: b64utf8(markdown),
        branch: branchOf(env),
        ...(sha ? { sha } : {})
      })
    });
    const out = await put.json().catch(() => ({}));
    // 用 200 返回业务错误：Cloudflare 会把 502 的响应体清空，前端就只剩一句「HTTP 502」
    if (!put.ok) {
      const msg = out.message || '';
      const hint = put.status === 403 || put.status === 404
        ? '（令牌没有写权限，需要 Contents: Read and write）'
        : '';
      return json({ ok: false, error: '写入失败（' + put.status + '）：' + msg + hint });
    }

    return json({
      ok: true,
      path,
      updated: !!sha,
      title,
      date,
      url: 'https://httcup.github.io/pro/post.html?p=' + encodeURIComponent(slug)
    });
  } catch (e) {
    return json({ error: String((e && e.message) || e) }, 500);
  }
}
