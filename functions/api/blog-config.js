// /api/blog-config —— 每个用户自己的「发布到博客」设置（VIP 功能）
//
//   GET                → { configured, repo, branch, prefix, login, defaultRepo, defaultBranch }
//   POST { token, repo, branch } → 校验令牌后加密保存；明文只从浏览器到服务端走一次
//   DELETE             → 删除自己的配置，回退到站点全局 GH_TOKEN
//
// 令牌存 D1 的 blog_config 表，AES-GCM 加密（见 _blogcfg.js）。任何 GET 都不返回明文。

import { json, preflight, currentUser } from '../_lib.js';
import { encryptToken, getBlogConfig } from '../_blogcfg.js';

const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
const REPO_RE = /^[A-Za-z0-9_.-]{1,60}\/[A-Za-z0-9_.-]{1,100}$/;

async function ghJson(token, path) {
  const res = await fetch('https://api.github.com' + path, {
    headers: {
      authorization: 'Bearer ' + token,
      accept: 'application/vnd.github+json',
      'user-agent': 'notes-blog-publisher'
    }
  });
  const body = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, body };
}

export async function onRequest({ request, env }) {
  if (request.method === 'OPTIONS') return preflight();

  const user = await currentUser(request, env);
  if (!user) return json({ error: '请先登录' }, 401);
  if (!env.DB) return json({ error: '还没绑定 D1 数据库' }, 503);
  const uid = String(user.uid || '');

  const defaults = {
    defaultRepo: str(env.GH_REPO, 80).trim() || 'httcup/pro',
    defaultBranch: str(env.GH_BRANCH, 40).trim() || 'main'
  };

  if (request.method === 'GET') {
    const cfg = await getBlogConfig(env, uid);
    return json({
      ok: true,
      configured: !!cfg,
      repo: cfg ? cfg.repo : defaults.defaultRepo,
      branch: cfg ? cfg.branch : defaults.defaultBranch,
      prefix: cfg ? cfg.prefix : '',
      login: cfg ? cfg.login : '',
      updatedAt: cfg ? cfg.updatedAt : 0,
      ...defaults,
      usingSelfToken: !!cfg
    });
  }

  if (request.method === 'DELETE') {
    try {
      await env.DB.prepare('DELETE FROM blog_config WHERE user_id = ?1').bind(uid).run();
      return json({ ok: true, usingSelfToken: false });
    } catch (e) {
      return json({ error: '数据库还没升级，请联系站主执行 schema-v22.sql' }, 424);
    }
  }

  if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405);

  let data = {};
  try { data = await request.json(); } catch (e) {}
  let token = str(data.token, 200).trim();
  const repo = (str(data.repo, 120).trim() || defaults.defaultRepo).replace(/^\/+|\/+$/g, '');
  const branch = str(data.branch, 60).trim() || defaults.defaultBranch;

  // 只改仓库/分支时令牌可以留空，沿用已保存的那把
  if (!token) {
    const old = await getBlogConfig(env, uid);
    token = old ? old.token : '';
  }
  if (!token) return json({ error: '请填写 GitHub 令牌' }, 400);
  if (!REPO_RE.test(repo)) return json({ error: '仓库要写成「用户名/仓库名」，例如 httcup/pro' }, 400);
  if (!/^[A-Za-z0-9_.\/-]{1,60}$/.test(branch)) return json({ error: '分支名不合法' }, 400);

  // 保存前先实测一次：身份、仓库是否存在、令牌能不能写
  const who = await ghJson(token, '/user');
  if (!who.ok) {
    return json({ error: '令牌无效（GitHub 返回 ' + who.status + '）' });
  }
  const repoInfo = await ghJson(token, '/repos/' + repo);
  if (!repoInfo.ok) {
    return json({ error: '打不开仓库 ' + repo + '（' + repoInfo.status + '）：请检查仓库名和令牌授权范围' });
  }
  const perms = repoInfo.body && repoInfo.body.permissions;
  if (perms && perms.push === false) {
    return json({ error: '这个令牌对 ' + repo + ' 只有读权限，需要 Contents: Read and write' });
  }

  try {
    const now = Date.now();
    await env.DB.prepare(
      `INSERT INTO blog_config (user_id, token_enc, repo, branch, token_prefix, github_login, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)
       ON CONFLICT(user_id) DO UPDATE SET
         token_enc=excluded.token_enc, repo=excluded.repo, branch=excluded.branch,
         token_prefix=excluded.token_prefix, github_login=excluded.github_login,
         updated_at=excluded.updated_at`
    ).bind(uid, await encryptToken(env, token), repo, branch, token.slice(0, 12) + '…', who.body.login || '', now).run();
  } catch (e) {
    return json({ error: '保存失败：数据库还没升级，请联系站主执行 schema-v22.sql' }, 424);
  }

  return json({
    ok: true,
    configured: true,
    repo,
    branch,
    prefix: token.slice(0, 12) + '…',
    login: who.body.login || '',
    usingSelfToken: true
  });
}
