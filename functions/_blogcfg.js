// 「发布到博客」的用户级配置：读写 D1，令牌在服务端加密存放。
//
// 表结构见 schema-v22.sql。密钥从 IVY_SECRET 派生，不新增环境变量；
// 数据库即便被拖库，没有 IVY_SECRET 也还原不出 GitHub 令牌。
// 只存密文；任何接口都不把明文令牌回给浏览器。

const enc = new TextEncoder();
const dec = new TextDecoder();

function bytesToB64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(s);
}

function b64ToBytes(s) {
  const bin = atob(String(s || ''));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function aesKey(env) {
  const seed = String((env && env.IVY_SECRET) || '');
  if (!seed) return null;
  const digest = await crypto.subtle.digest('SHA-256', enc.encode(seed + ':blog-config:v1'));
  return crypto.subtle.importKey('raw', digest, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

export async function encryptToken(env, plain) {
  const key = await aesKey(env);
  if (!key) throw new Error('服务端还没配置 IVY_SECRET');
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);
  const buf = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(String(plain || '')));
  const all = new Uint8Array(iv.length + buf.byteLength);
  all.set(iv, 0);
  all.set(new Uint8Array(buf), iv.length);
  return bytesToB64(all);
}

export async function decryptToken(env, stored) {
  const key = await aesKey(env);
  if (!key) return '';
  try {
    const all = b64ToBytes(stored);
    if (all.length <= 12) return '';
    const buf = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: all.slice(0, 12) }, key, all.slice(12)
    );
    return dec.decode(buf);
  } catch (e) {
    return '';
  }
}

// 读某个用户保存的配置；没配 / 解密失败都返回 null，调用方回退到站点全局配置。
export async function getBlogConfig(env, uid) {
  if (!env || !env.DB || !uid) return null;
  try {
    const row = await env.DB.prepare(
      'SELECT token_enc, repo, branch, token_prefix, github_login, updated_at FROM blog_config WHERE user_id = ?1'
    ).bind(String(uid)).first();
    if (!row) return null;
    const token = await decryptToken(env, row.token_enc);
    if (!token) return null;
    return {
      token,
      repo: String(row.repo || '').trim(),
      branch: String(row.branch || 'main').trim() || 'main',
      prefix: String(row.token_prefix || ''),
      login: String(row.github_login || ''),
      updatedAt: Number(row.updated_at || 0)
    };
  } catch (e) {
    return null;
  }
}
