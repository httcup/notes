/* 发布到博客 —— 挂在「分享」菜单里的一项
 *
 * 不碰主应用：只读两个 localStorage 键
 *   ivy.sync               登录令牌
 *   ivynote.replica.v1     当前打开的是哪篇笔记、笔记内容
 * 然后 POST /api/blog，由服务端写进博客仓库的 posts/xxx.md。
 *
 * 入口：index.html 的 openShareMenu() 里有一项
 *   ['发布到博客', '', '', 'upload', ()=>window.__blogPublish()]
 * 由本文件导出 window.__blogPublish；脚本不存在时那一项不显示。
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

  function escHtml(t) {
    return String(t == null ? '' : t).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function fmtAt(ts) {
    var d = new Date(Number(ts) || 0);
    if (isNaN(d.getTime())) return '';
    var p = function (n) { return (n < 10 ? '0' : '') + n; };
    return (d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }

  // 本地时区的今天，YYYY-MM-DD
  function todayStr() {
    var d = new Date();
    var p = function (n) { return (n < 10 ? '0' : '') + n; };
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
  }

  // 优先用应用自己的 toast，拿不到再退回 alert
  function notify(text) {
    try {
      if (typeof window.toast === 'function') { window.toast(text); return; }
    } catch (e) { /* 忽略 */ }
    alert(text);
  }

  /* ---------------- UI：只留弹窗，不再有悬浮按钮 ---------------- */
  // 不用 Shadow DOM：host 做 fixed 定位时，内部弹窗的命中测试会失效（按钮看得见点不动）。
  // 改成普通 DOM + #bp-root 前缀样式，作用域照样隔离，交互就是正常网页行为。
  var host = document.createElement('div');
  host.id = 'bp-root';
  host.setAttribute('data-blog-publish', '');
  host.style.cssText = 'position:fixed;inset:0;z-index:9500;display:none;';

  var root = host;

  function injectCSS() {
    if (document.getElementById('bp-style')) return;
    var st = document.createElement('style');
    st.id = 'bp-style';
    st.textContent = [
      '#bp-root{position:fixed;inset:0;z-index:9500;display:none}',
      '#bp-root *{box-sizing:border-box;font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif}',
      '#bp-root .mask{position:fixed;inset:0;background:rgba(20,20,22,.38);display:flex;align-items:center;justify-content:center;padding:20px;z-index:9999}',
      '#bp-root .card{width:100%;max-width:380px;background:#fff;border-radius:16px;padding:20px;box-shadow:0 24px 60px rgba(0,0,0,.28);border:.5px solid rgba(0,0,0,.08)}',
      '#bp-root h3{margin:0 0 4px;font-size:15px;font-weight:600;color:#1c1f22}',
      '#bp-root p.sub{margin:0 0 16px;font-size:12px;color:#8b929a;line-height:1.6}',
      '#bp-root label{display:block;font-size:11.5px;color:#8b929a;margin:0 0 5px}',
      '#bp-root label em{font-style:normal;color:#b8bec6;margin-left:4px;font-size:10.5px}',
      '#bp-root input,#bp-root textarea{width:100%;padding:0 10px;border:1px solid #e3e6ea;border-radius:9px;font-size:13px;color:#1c1f22;background:#fbfbfc;outline:none;font-family:inherit}',
      '#bp-root input{height:34px}',
      '#bp-root textarea{height:56px;padding:8px 10px;line-height:1.55;resize:vertical}',
      '#bp-root input:focus,#bp-root textarea:focus{border-color:#3f7a5b;background:#fff}',
      '#bp-root input.locked{background:#eef0f2;color:#8b929a;cursor:not-allowed}',
      '#bp-root input.locked:focus{border-color:#e3e6ea;background:#eef0f2}',
      '#bp-root .row{display:flex;gap:10px;margin-bottom:11px}',
      '#bp-root .row>div{flex:1;min-width:0}',
      '#bp-root .foot{display:flex;gap:10px;justify-content:flex-end;margin-top:16px}',
      '#bp-root button.ghost{height:34px;padding:0 14px;border-radius:9px;border:1px solid #e3e6ea;background:#fff;color:#5a6169;font-size:13px;cursor:pointer}',
      '#bp-root button.go{height:34px;padding:0 16px;border-radius:9px;border:0;background:#2f6f52;color:#fff;font-size:13px;cursor:pointer}',
      '#bp-root button.go:disabled{opacity:.6;cursor:default}',
      '#bp-root .msg{margin-top:12px;font-size:12px;line-height:1.7;color:#8b929a;word-break:break-all}',
      '#bp-root .bp-last{padding:8px 10px;margin:0 0 14px;border-radius:9px;background:#f4f6f5;border:.5px solid #e3e6ea;font-size:11.5px;line-height:1.65;color:#5a6169}',
      '#bp-root .bp-last b{color:#1c1f22;font-weight:600}',
      '#bp-root .bp-last code{font-size:11px;color:#3f7a5b;word-break:break-all}',
      '#bp-root .bp-last .dirty{color:#a8712a}',
      '@media (prefers-color-scheme:dark){#bp-root .bp-last{background:#25292d;border-color:#333940;color:#c3c8cd}#bp-root .bp-last b{color:#eceef0}}',
      '#bp-root .msg.err{color:#c0392b}',
      '#bp-root .msg.ok{color:#2f6f52}',
      '#bp-root a{color:#2f6f52}',
      '@media (prefers-color-scheme:dark){',
      '#bp-root .card{background:#1d2023;border-color:rgba(255,255,255,.1)}',
      '#bp-root h3{color:#eceef0}',
      '#bp-root input,#bp-root textarea{background:#25292d;border-color:#333940;color:#e6e8ea}',
      '#bp-root input.locked,#bp-root input.locked:focus{background:#262a2e;color:#8a9199;border-color:#30353a}',
      '#bp-root button.ghost{background:#25292d;border-color:#333940;color:#c3c8cd}',
      '}'
    ].join('\n');
    (document.head || document.documentElement).appendChild(st);
  }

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
    host.style.display = 'none';
  }

  /* 「这篇发过没」：主应用把记录存在 S.blogPublished 里，通过 __blogStateOf 问它 */
  function blogStateOf(note) {
    try {
      if (typeof window.__blogStateOf === 'function') return window.__blogStateOf(note.id) || null;
    } catch (e) { /* 忽略 */ }
    return null;
  }
  function slugOfPath(p) {
    return String(p || '').replace(/^\/?(posts\/)?/, '').replace(/\.md$/i, '');
  }
  function recSlugOf(bs) {
    if (!bs) return '';
    return String(bs.slug || slugOfPath(bs.path) || '').trim();
  }
  function recDateOf(bs) {
    if (!bs) return '';
    if (/^\d{4}-\d{2}-\d{2}$/.test(String(bs.date || ''))) return String(bs.date);
    var m = /(\d{4}-\d{2}-\d{2})/.exec(String(bs.path || bs.slug || ''));
    return m ? m[1] : '';
  }
  function lastLineHtml(note, bs) {
    if (!bs) return '<div class="bp-last">这篇还没发布过</div>';
    return '<div class="bp-last">上次发布 <b>' + fmtAt(bs.at) + '</b> · <code>' + escHtml(bs.path) + '</code>' +
      (bs.dirty ? '<span class="dirty"> · 之后又改过内容，更新会覆盖同一篇</span>' : ' · 内容没有改动') +
      '<br>更新会沿用原链接，文章的置顶 / 草稿标记会保留</div>';
  }

  function openModal(note, config) {
    closeModal();
    var s = state() || {};
    var nb = notebookName(s, note.notebook_id || note.notebookId);
    var tags = Array.isArray(note.tags) ? note.tags.join(', ') : (note.tags || '');
    var title = note.title || '';

    // 这篇之前发过没有：发过就沿用原来的链接后缀和发布日期，
    // 否则更新会被当成新文章再发一遍（原来那篇置顶了也不会被覆盖）。
    var bs0 = blogStateOf(note);
    var oldSlug = recSlugOf(bs0);
    var oldDate = recDateOf(bs0);

    var m = document.createElement('div');
    m.className = 'mask';
    m.innerHTML =
      '<div class="card">' +
      '<h3>' + (oldSlug ? '更新博客文章' : '发布到博客') + '</h3>' +
      '<p class="sub">写到 <b>' + config.repo + '</b> 的 <code>posts/</code>，推送后博客会在十几秒内自动更新。</p>' +
      lastLineHtml(note, bs0) +
      '<div class="row"><div><label>标题</label><input id="bp-title" value=""></div></div>' +
      '<div class="row"><div><label>分类</label><input id="bp-cat" value="" placeholder="随笔"></div>' +
      '<div><label>标签</label><input id="bp-tags" placeholder="用逗号隔开"></div></div>' +
      '<div class="row"><div><label>发布日期<em>' + (oldSlug ? '改它不会换链接' : '选填') + '</em></label><input id="bp-date" type="date"></div>' +
      '<div><label>链接后缀<em>' + (oldSlug ? '沿用原链接' : '选填') + '</em></label><input id="bp-slug" placeholder="按标题自动生成"></div></div>' +
      '<div class="row"><div><label>摘要<em>选填</em></label><textarea id="bp-summary" rows="2" placeholder="留空则自动取正文开头"></textarea></div></div>' +
      '<div class="msg">正文会带上 front matter（标题 / 日期 / 分类 / 标签 / 摘要）原样写入。</div>' +
      '<div class="foot"><button class="ghost" id="bp-cancel">取消</button><button class="go" id="bp-go">' + (oldSlug ? '更新文章' : '发布') + '</button></div>' +
      '</div>';
    // 必须挂进 shadow root，否则拿不到上面的样式
    host.style.display = 'block';
    root.appendChild(m);
    modal = m;

    var $ = function (id) { return m.querySelector('#' + id); };
    $('bp-title').value = title;
    $('bp-cat').value = nb || '随笔';
    $('bp-tags').value = tags;
    if ($('bp-date')) $('bp-date').value = oldDate || todayStr();
    if ($('bp-slug')) {
      $('bp-slug').value = oldSlug;
      if (oldSlug) {
        // 已发布过：链接后缀固定成原来那个，免得改标题 / 换天再点发布又多出一篇
        $('bp-slug').readOnly = true;
        $('bp-slug').classList.add('locked');
        $('bp-slug').title = '这篇已经发布过，沿用原来的链接后缀（posts/' + oldSlug + '.md）';
      }
    }

    $('bp-cancel').onclick = closeModal;
    m.addEventListener('click', function (e) { if (e.target === m) closeModal(); });

    $('bp-go').onclick = function () {
      var btn = $('bp-go');
      var t = $('bp-title').value.trim();
      if (!t) { toast('标题不能为空', 'err'); return; }
      btn.disabled = true;
      btn.textContent = oldSlug ? '更新中…' : '发布中…';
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
          date: $('bp-date') ? $('bp-date').value.trim() : '',
          summary: $('bp-summary') ? $('bp-summary').value.trim() : '',
          // 有记录就用原来的 slug（输入框被锁住也该带上）；输入框被清空也兜底不被当成新文章
          slug: ($('bp-slug') ? $('bp-slug').value.trim() : '') || oldSlug || ''
        })
      })
        .then(function (r) {
          // 不直接 r.json()：接口出错时可能返回 HTML，那样只会看到「Unexpected token '<'」
          return r.text().then(function (t) {
            var j = null;
            try { j = JSON.parse(t); } catch (e) { j = null; }
            if (!j) {
              j = { error: '接口返回了非 JSON（HTTP ' + r.status + '）：' + t.replace(/\s+/g, ' ').slice(0, 180) };
            }
            return { ok: r.ok, j: j };
          });
        })
        .then(function (res) {
          btn.disabled = false;
          btn.textContent = oldSlug ? '更新文章' : '发布';
          if (!res.ok || !res.j.ok) {
            toast((res.j && res.j.error) || '发布失败', 'err');
            return;
          }
          try {
            if (typeof window.__blogMarkPublished === 'function') window.__blogMarkPublished(note.id, res.j);
          } catch (e) { /* 记录失败不影响发布结果 */ }
          // 这次写完以后这篇就算「发过了」：把弹窗切成更新态，别让再点一次又当成新发布
          var nslug = (res.j && res.j.slug) || slugOfPath(res.j && res.j.path) || oldSlug;
          if (nslug) {
            oldSlug = nslug;
            if ($('bp-slug')) {
              $('bp-slug').value = nslug;
              $('bp-slug').readOnly = true;
              $('bp-slug').classList.add('locked');
            }
            btn.textContent = '更新文章';
            var h3 = m.querySelector('.card h3');
            if (h3) h3.textContent = '更新博客文章';
          }
          toast((res.j.updated ? '已更新：' : '已发布：') + '<a href="' + res.j.url + '" target="_blank" rel="noopener">' +
            res.j.path + '</a><br>十几秒后刷新博客首页即可看到。', 'ok');
        })
        .catch(function (e) {
          btn.disabled = false;
          btn.textContent = oldSlug ? '更新文章' : '发布';
          toast('请求失败：' + (e && e.message ? e.message : e), 'err');
        });
    };
  }

  function publish() {
    var note = activeNote();
    if (!note) { notify('先打开一篇笔记，再点发布。'); return; }
    if (!auth().token && !auth().key) { notify('还没登录笔记账号，登录后才能发布。'); return; }
    fetch('/api/blog', { headers: headers() })
      .then(function (r) {
        return r.text().then(function (t) {
          try { return JSON.parse(t); } catch (e) {
            return { error: '读取发布配置失败（HTTP ' + r.status + '）：' + t.replace(/\s+/g, ' ').slice(0, 160) };
          }
        });
      })
      .then(function (cfg) {
        if (cfg.error) { notify(cfg.error); return; }
        if (!cfg.allowed) {
          notify(cfg.vip === false
            ? '发布到博客是 VIP 功能，请联系站主在管理后台开通 VIP。'
            : '当前账号没有发布权限。');
          return;
        }
        if (!cfg.configured) {
          notify('还没配置 GitHub 令牌：去「设置 → 账户 → 博客发布」填自己的令牌和仓库。');
          return;
        }
        openModal(note, cfg);
      })
      .catch(function () { notify('连不上发布接口。'); });
  }

  function mount() {
    // 只挂一个全屏容器装弹窗；挂在 body 上，被重写就补回去
    injectCSS();
    (document.body || document.documentElement).appendChild(host);
    // 菜单项通过它调用
    window.__blogPublish = publish;
    setInterval(function () {
      if (!host.isConnected) (document.body || document.documentElement).appendChild(host);
    }, 1500);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount);
  else mount();
})();
