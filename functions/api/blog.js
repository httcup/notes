// /api/blog —— 把「随手笔记」里的一篇笔记发布到静态博客仓库
//
//   GET  /api/blog           （需登录）→ { configured, repo, branch, allowed, vip, usingSelfToken }
//   POST /api/blog           （需登录，VIP）
//        body { noteId, title, body, category, tags, date, summary, slug }
//        date / summary 选填：date 传 YYYY-MM-DD 可补发旧笔记，summary 留空则自动截正文
//        → 在 posts/<slug>.md 写入带 front matter 的 Markdown
//
// 权限：VIP 功能。主人账号天然是 VIP；其它账号由后台开通。
// 令牌：优先用本人在 /api/blog-config 里填的 GitHub 令牌与仓库；没填才回退到站点全局配置。
//
// 站点级回退环境变量（Cloudflare Pages → Settings → Environment variables）：
//   GH_TOKEN   站点全局令牌，只给默认仓库的 Contents: Read and write
//   GH_REPO    可选，默认 httcup/pro
//   GH_BRANCH  可选，默认 main
//   BLOG_ALLOW 可选，额外放行的账号（uid 或账号名，逗号分隔）；VIP 不受它限制
//
// 为什么在服务端做：令牌不能落到浏览器里；顺带把相对图片地址补成绝对地址。

import { json, preflight, currentUser, vipState, adminUid } from '../_lib.js';
import { getBlogConfig } from '../_blogcfg.js';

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

// 更新已有文章时保留后台手动设置的标记（置顶/草稿），避免一更新就被冲掉
function keptFlags(md) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(String(md || ''));
  if (!m) return [];
  return m[1]
    .split(/\r?\n/)
    .filter((line) => /^\s*(pinned|draft)\s*:/i.test(line))
    .map((line) => line.trim());
}

function b64ToUtf8(b64) {
  try {
    const bin = atob(String(b64 || '').replace(/\s+/g, ''));
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    return new TextDecoder().decode(bytes);
  } catch (e) {
    return '';
  }
}

function buildMarkdown({ title, body, category, tags, date, summary, origin, flags }) {
  const fm = [
    '---',
    'title: ' + yamlValue(title),
    'date: ' + date,
    'category: ' + yamlValue(category || '随笔'),
    'tags: [' + (tags || []).map(yamlValue).join(', ') + ']',
    'summary: ' + yamlValue(summary || makeSummary(body))
  ];
  (flags || []).forEach((line) => fm.push(line));
  fm.push('---', '');

  let content = absolutize(body, origin).trim();
  // 正文开头如果又是一级标题（跟 title 重复），去掉，避免页面上标题出现两次
  const h1 = /^#\s+(.+?)\s*$/m.exec(content);
  if (h1 && h1.index === 0 && h1[1].trim() === title.trim()) {
    content = content.slice(h1[0].length).replace(/^\n+/, '');
  }
  return fm.join('\n') + '\n' + content + '\n';
}

async function gh(token, repo, path, init) {
  const res = await fetch('https://api.github.com/repos/' + repo + path, {
    ...init,
    headers: {
      authorization: 'Bearer ' + token,
      accept: 'application/vnd.github+json',
      'user-agent': 'notes-blog-publisher',
      'content-type': 'application/json',
      ...(init && init.headers)
    }
  });
  return res;
}

// 仓库 → GitHub Pages 文章地址；支持 owner.github.io 这种用户站点仓库
function postUrl(repo, slug) {
  const parts = String(repo || '').split('/');
  const owner = parts[0] || '';
  const name = parts[1] || '';
  const base = name === owner + '.github.io'
    ? 'https://' + owner + '.github.io/'
    : 'https://' + owner + '.github.io/' + name + '/';
  return base + 'post.html?p=' + encodeURIComponent(slug);
}

export async function onRequest({ request, env }) {
  if (request.method === 'OPTIONS') return preflight();

  const user = await currentUser(request, env);
  if (!user) return json({ error: '请先登录' }, 401);

  const uid = String(user.uid || '').toLowerCase();
  const vs = await vipState(env, user.uid);
  const allow = String(env.BLOG_ALLOW || '').split(/[,，\s]+/).filter(Boolean).map((s) => s.toLowerCase());
  const allowed = !!vs.vip || allow.includes(uid) || allow.includes(String(user.name || '').toLowerCase());

  // 本人令牌优先。只有主人账号能沿用站点全局令牌；
  // 其它 VIP 必须填自己的，避免把别人的文章写进站主的博客。
  const mine = await getBlogConfig(env, user.uid);
  const isOwner = uid === String(adminUid(env)).toLowerCase();
  const token = mine ? mine.token : (isOwner ? String(env.GH_TOKEN || '') : '');
  const repo = mine && mine.repo ? mine.repo : repoOf(env);
  const branch = mine && mine.branch ? mine.branch : branchOf(env);

  if (request.method === 'GET') {
    return json({
      configured: !!token,
      repo,
      branch,
      allowed,
      vip: !!vs.vip,
      vipUntil: vs.until || 0,
      usingSelfToken: !!mine
    });
  }

  if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405);
  if (!allowed) {
    return json({
      ok: false,
      error: '发布到博客是 VIP 功能，当前账号还没开通。请联系站主在管理后台开通 VIP。'
    });
  }
  if (!token) {
    return json({
      ok: false,
      error: '还没配置 GitHub 令牌：去「设置 → 账户 → 博客发布」填自己的令牌和仓库。'
    });
  }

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

  /* 更新已发布的笔记：正常由前端把上次记录的链接后缀带上来。
     万一没带（换设备还没拉到发布记录 / 老版本客户端），再按 noteId 查一次账号里的
     发布记录，沿用原来的 posts/xxx.md —— 否则会按今天日期生成新文件名，
     变成「重新发布一篇」，原来那篇的置顶 / 草稿状态也就丢在旧文件上了。 */
  let savedRec = null;
  if (!slug && noteId) {
    try {
      const row = await env.DB.prepare('SELECT json FROM user_prefs WHERE user_id = ?1').bind(uid).first();
      const prefs = row && row.json ? JSON.parse(row.json) : null;
      const rec = prefs && prefs.blogPublished && prefs.blogPublished[noteId];
      const pm = rec && rec.path ? /^posts\/(.+)\.md$/.exec(String(rec.path)) : null;
      if (pm) { slug = pm[1]; savedRec = rec; }
    } catch (e) { /* 查不到记录就按新文章处理 */ }
  }

  if (!slug) {
    const base = slugFromTitle(title) || 'note-' + (await sha256(title + noteId)).slice(0, 6);
    slug = date + '-' + base;
  }
  // 靠账号记录兜底认出是「同一篇」时，日期也沿用原来的，别让 front matter 的日期跟着漂
  if (savedRec) {
    const sd = /^\d{4}-\d{2}-\d{2}$/.test(String(savedRec.date || ''))
      ? String(savedRec.date)
      : ((/^(\d{4}-\d{2}-\d{2})-/.exec(slug) || [])[1] || '');
    if (sd) date = sd;
  }
  const path = 'posts/' + slug + '.md';
  const origin = new URL(request.url).origin;

  try {
    // 已存在就带上 sha 做更新，并把原有的置顶/草稿标记继承过来
    let sha;
    let flags = [];
    const head = await gh(token, repo, '/contents/' + encodeURI(path) + '?ref=' + encodeURIComponent(branch), { method: 'GET' });
    if (head.ok) {
      const j = await head.json();
      sha = j && j.sha;
      flags = keptFlags(b64ToUtf8(j && j.content));
    } else if (head.status !== 404) {
      const t = await head.text();
      return json({ ok: false, error: '读仓库失败（' + head.status + '）：' + t.slice(0, 200) });
    }
    const markdown = buildMarkdown({ title, body, category, tags, date, summary, origin, flags });

    const put = await gh(token, repo, '/contents/' + encodeURI(path), {
      method: 'PUT',
      body: JSON.stringify({
        message: (sha ? 'post: 更新《' : 'post: 发布《') + title + '》（来自随手笔记）',
        content: b64utf8(markdown),
        branch,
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
      repo,
      slug,
      updated: !!sha,
      title,
      date,
      url: postUrl(repo, slug)
    });
  } catch (e) {
    return json({ error: String((e && e.message) || e) }, 500);
  }
}
