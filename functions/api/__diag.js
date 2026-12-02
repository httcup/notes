// 临时诊断端点：验证 Cloudflare → GitHub 的调用链，查完即删
export async function onRequest({ env }) {
  const t0 = Date.now();
  const out = {
    hasToken: !!env.GH_TOKEN,
    tokenLen: (env.GH_TOKEN || '').length,
    repo: env.GH_REPO || '(默认 httcup/pro)',
    adminUid: env.ADMIN_UID || '(空)',
    allow: env.BLOG_ALLOW || '(空)',
    hasSecret: !!env.IVY_SECRET,
    db: !!env.DB
  };
  try {
    const r = await fetch('https://api.github.com/repos/httcup/pro', {
      headers: {
        authorization: 'Bearer ' + (env.GH_TOKEN || ''),
        accept: 'application/vnd.github+json',
        'user-agent': 'notes-blog-publisher'
      }
    });
    out.ghStatus = r.status;
    out.ghMs = Date.now() - t0;
    const j = await r.json().catch(() => ({}));
    out.ghMsg = j.message || '';
    out.ghPerm = j.permissions || null;
  } catch (e) {
    out.ghError = String((e && e.message) || e);
    out.ghMs = Date.now() - t0;
  }
  return new Response(JSON.stringify(out, null, 2), {
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
  });
}
