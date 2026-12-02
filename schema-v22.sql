-- 用户自己的「发布到博客」配置：GitHub 令牌 + 目标仓库。
-- 令牌用 AES-GCM 加密后存 base64；密钥由服务端 IVY_SECRET 派生，数据库泄露也拿不到可用令牌。
-- 每个 VIP 用户一套，互不共用；没配的用户回退到站点全局的 GH_TOKEN / GH_REPO。
CREATE TABLE IF NOT EXISTS blog_config (
  user_id TEXT PRIMARY KEY,
  token_enc TEXT NOT NULL,
  repo TEXT NOT NULL,
  branch TEXT NOT NULL DEFAULT 'main',
  token_prefix TEXT NOT NULL DEFAULT '',
  github_login TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0
);
