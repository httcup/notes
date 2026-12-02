/* 发布到博客 —— 给 n.139t.cn 加一颗小按钮
 *
 * 不碰主应用：只读两个 localStorage 键
 *   ivy.sync               登录令牌
 *   ivynote.replica.v1     当前打开的是哪篇笔记、笔记内容
 * 然后 POST /api/blog，由服务端写进博客仓库的 posts/xxx.md。
 *
 * 由 functions/index.js 在首页注入 <script src="/blog-publish.js" defer>。
 */
(function () {
  'use strict';

  var TOKEN_KEY = 'ivy.sync';
  var STATE_KEY = 'ivynote.replica.v1';

  function readJSON(key) {
    try { return JSON.parse(localStorage.getItem(key) || 'null'); } catch (e) { return null; }
  }

  function auth() {
    var s = readJSON(TOKEN_KEY) || {};
    return { token: s.token || '', key: s.key || '' };
  }

  function state() { return readJSON(STATE_KEY); }

  function activeNote() {
    var s = state();
    if (!s || !Array.isArray(s.notes) || !s.active) return null;
    for (var i = 0; i < s.notes.length; i++) {
      if (s.notes[i] && s.notes[i].id === s.active) return s.notes[i];
    }
    return null;
  }

  function notebookName(s, id) {
    if (!s || !Array.isArray(s.notebooks)) return '';
    for (var i = 0; i < s.notebooks.length; i++) {
      if (s.notebooks[i] && s.notebooks[i].id === id) return s.notebooks[i].name || '';
    }
    return '';
  }

  function headers() {
    var a = auth();
    var h = { 'content-type': 'application/json' };
    if (a.token) h.authorization = 'Bearer ' + a.token;
    else if (a.key) h['x-ivy-key'] = a.key;
    return h;
  }

  /* ---------------- UI ---------------- */
  var host = document.createElement('div');
  host.setAttribute('data-blog-publish', '');
  host.style.cssText = 'position:fixed;z-index:8800;right:16px;bottom:44px;';
  if (window.innerWidth <= 720) host.style.bottom = 'calc(78px + env(safe-area-inset-bottom))';

  var root = host.attachShadow ? host.attachShadow({ mode: 'open' }) : host;
  root.innerHTML =
    '<style>' +
    ':host{all:initial}' +
    '*{box-sizing:border-box;font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif}' +
    '.btn{display:inline-flex;align-items:center;gap:6px;height:32px;padding:0 12px;border-radius:16px;' +
    'border:.5px solid rgba(0,0,0,.12);background:rgba(255,255,255,.92);color:#333;font-size:12.5px;cursor:pointer;' +
    'box-shadow:0 2px 10px rgba(0,0,0,.08);backdrop-filter:blur(8px);transition:.16s;white-space:nowrap}' +
    '.btn:hover{background:#fff;box-shadow:0 4px 14px rgba(0,0,0,.12);transform:translateY(-1px)}' +
    '.btn svg{width:13px;height:13px;opacity:.7}' +
    '.mask{position:fixed;inset:0;background:rgba(20,20,22,.38);backdrop-filter:blur(2px);display:flex;' +
    'align-items:center;justify-content:center;padding:20px;z-index:9999}' +
    '.card{width:100%;max-width:380px;background:#fff;border-radius:16px;padding:20px;box-shadow:0 24px 60px rgba(0,0,0,.28);' +
    'border:.5px solid rgba(0,0,0,.08)}' +
    'h3{margin:0 0 4px;font-size:15px;font-weight:600;color:#1c1f22}' +
    'p.sub{margin:0 0 16px;font-size:12px;color:#8b929a;line-height:1.6}' +
    'label{display:block;font-size:11.5px;color:#8b929a;margin:0 0 5px}' +
    'input{width:100%;height:34px;padding:0 10px;border:1px solid #e3e6ea;border-radius:9px;font-size:13px;' +
    'color:#1c1f22;background:#fbfbfc;outline:none}' +
    'input:focus{border-color:#3f7a5b;background:#fff}' +
    '.row{display:flex;gap:10px;margin-bottom:11px}.row>div{flex:1;min-width:0}' +
    '.foot{display:flex;gap:10px;justify-content:flex-end;margin-top:16px}' +
    'button.ghost{height:34px;padding:0 14px;border-radius:9px;border:1px solid #e3e6ea;background:#fff;color:#5a6169;font-size:13px;cursor:pointer}' +
    'button.go{height:34px;padding:0 16px;border-radius:9px;border:0;background:#2f6f52;color:#fff;font-size:13px;cursor:pointer}' +
    'button.go:disabled{opacity:.6;cursor:default}' +
    '.msg{margin-top:12px;font-size:12px;line-height:1.7;color:#8b929a;word-break:break-all}' +
    '.msg.err{color:#c0392b}.msg.ok{color:#2f6f52}' +
    'a{color:#2f6f52}' +
    '@media (prefers-color-scheme:dark){' +
    '.btn{background:rgba(32,34,36,.9);color:#e6e8ea;border-color:rgba(255,255,255,.12)}' +
    '.card{background:#1d2023;border-color:rgba(255,255,255,.1)}h3{color:#eceef0}' +
    'input{background:#25292d;border-color:#333940;color:#e6e8ea}' +
    'button.ghost{background:#25292d;border-color:#333940;color:#c3c8cd}}' +
    '</style>' +
    '<button class="btn" id="publishBtn" type="button">' +
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' +
    '<path d="M12 16V4M7 9l5-5 5 5"/><path d="M4 16v3a1.5 1.5 0 0 0 1.5 1.5h13A1.5 1.5 0 0 0 20 19v-3"/></svg>' +
    '<span>发布到博客</span></button>';

  var modal = null;

  function toast(text, kind) {
    if (!modal) return;
    var m = modal.querySelector('.msg');
    m.className = 'msg' + (kind ? ' ' + kind : '');
    m.innerHTML = text;
  }

  function closeModal() {
    if (modal && modal.parentNode) modal.parentNode.removeChild(modal);
    modal = null;
    host.style.zIndex = '8800';
  }

  function openModal(note, config) {
    closeModal();
    var s = state() || {};
    var nb = notebookName(s, note.notebook_id || note.notebookId);
    var tags = Array.isArray(note.tags) ? note.tags.join(', ') : (note.tags || '');
    var title = note.title || '';

    var m = document.createElement('div');
    m.className = 'mask';
    m.innerHTML =
      '<div class="card">' +
      '<h3>发布到博客</h3>' +
      '<p class="sub">写到 <b>' + config.repo + '</b> 的 <code>posts/</code>，推送后博客会在十几秒内自动更新。</p>' +
      '<div class="row"><div><label>标题</label><input id="bp-title" value=""></div></div>' +
      '<div class="row"><div><label>分类</label><input id="bp-cat" value="" placeholder="随笔"></div>' +
      '<div><label>标签</label><input id="bp-tags" placeholder="用逗号隔开"></div></div>' +
      '<div class="row"><div><label>链接后缀（可留空）</label><input id="bp-slug" placeholder="不填按标题自动生成"></div></div>' +
      '<div class="msg">正文会带上 front matter（标题 / 日期 / 分类 / 标签 / 摘要）原样写入。</div>' +
      '<div class="foot"><button class="ghost" id="bp-cancel">取消</button><button class="go" id="bp-go">发布</button></div>' +
      '</div>';
    // 必须挂进 shadow root，否则拿不到上面的样式
    host.style.zIndex = '9500';
    root.appendChild(m);
    modal = m;

    var $ = function (id) { return m.querySelector('#' + id); };
    $('bp-title').value = title;
    $('bp-cat').value = nb || '随笔';
    $('bp-tags').value = tags;

    $('bp-cancel').onclick = closeModal;
    m.addEventListener('click', function (e) { if (e.target === m) closeModal(); });

    $('bp-go').onclick = function () {
      var btn = $('bp-go');
      var t = $('bp-title').value.trim();
      if (!t) { toast('标题不能为空', 'err'); return; }
      btn.disabled = true;
      btn.textContent = '发布中…';
      toast('正在写入仓库…');

      fetch('/api/blog', {
        method: 'POST',
        headers: headers(),
        body: JSON.stringify({
          noteId: note.id,
          title: t,
          body: note.body || '',
          category: $('bp-cat').value.trim(),
          tags: $('bp-tags').value.trim(),
          slug: $('bp-slug').value.trim()
        })
      })
        .then(function (r) { return r.json().then(function (j) { return { ok: r.ok, j: j }; }); })
        .then(function (res) {
          btn.disabled = false;
          btn.textContent = '发布';
          if (!res.ok || !res.j.ok) {
            toast((res.j && res.j.error) || '发布失败', 'err');
            return;
          }
          toast((res.j.updated ? '已更新：' : '已发布：') + '<a href="' + res.j.url + '" target="_blank" rel="noopener">' +
            res.j.path + '</a><br>十几秒后刷新博客首页即可看到。', 'ok');
        })
        .catch(function (e) {
          btn.disabled = false;
          btn.textContent = '发布';
          toast('请求失败：' + (e && e.message ? e.message : e), 'err');
        });
    };
  }

  function onClick() {
    var note = activeNote();
    if (!note) {
      alert('先打开一篇笔记，再点发布。');
      return;
    }
    if (!auth().token && !auth().key) {
      alert('还没登录笔记账号，登录后才能发布。');
      return;
    }
    fetch('/api/blog', { headers: headers() })
      .then(function (r) { return r.json(); })
      .then(function (cfg) {
        if (!cfg.configured) {
          alert('服务端还没配置 GH_TOKEN，先在 Cloudflare Pages 里加这个环境变量。');
          return;
        }
        if (!cfg.allowed) {
          alert('当前账号没有发布权限（只能主人账号发）。');
          return;
        }
        openModal(note, cfg);
      })
      .catch(function () { alert('连不上发布接口。'); });
  }

  function mount() {
    // 挂在 <html> 上：应用初始化时可能会重写 body.innerHTML，挂 body 会被冲掉
    (document.body || document.documentElement).appendChild(host);
    root.querySelector('#publishBtn').addEventListener('click', onClick);
    // 万一被重写掉了，过一会儿补回去（只在丢失时才动，开销可忽略）
    setInterval(function () {
      if (!host.isConnected) (document.body || document.documentElement).appendChild(host);
    }, 1500);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount);
  else mount();
})();
