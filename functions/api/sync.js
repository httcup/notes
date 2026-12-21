// /api/sync  按账号隔离的双向同步（updatedAt 后写覆盖）
import { json, preflight, currentUser } from '../_lib.js';

function safeTags(s) {
  try {
    const v = JSON.parse(s);
    return Array.isArray(v) ? v.filter((x) => typeof x === 'string').slice(0, 20) : [];
  } catch (e) {
    return [];
  }
}

// 笔记本密码锁：只认 salt/hash/iter/hint 这几个字段，别把乱七八糟的东西存进来
function safeLock(raw) {
  if (!raw) return null;
  let v = raw;
  if (typeof raw === 'string') {
    try { v = JSON.parse(raw); } catch (e) { return null; }
  }
  if (!v || typeof v !== 'object') return null;
  const salt = str(v.salt, 120), hash = str(v.hash, 200);
  if (!salt || !hash) return null;
  const iter = Math.max(10000, Math.min(600000, Number(v.iter) || 150000));
  return { salt, hash, iter, hint: str(v.hint, 80), at: Number(v.at) || 0 };
}

function str(v, max) {
  return typeof v === 'string' ? v.slice(0, max) : '';
}

function num(v, def = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : def;
}

/* 财务账本：结构固定（账户 / 分类 / 流水 / 物品），字段逐个过一遍再存，
   免得客户端塞进来脏数据或者奇怪的类型 */
function safeFinance(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const arr = (v, max) => (Array.isArray(v) ? v.slice(0, max) : []);

  const accounts = arr(raw.accounts, 100).map((a) => ({
    id: str(a && a.id, 60),
    name: str(a && a.name, 40),
    type: str(a && a.type, 20),
    initialCents: Math.round(num(a && a.initialCents)),
    icon: str(a && a.icon, 8),
    color: str(a && a.color, 16),
    sortOrder: num(a && a.sortOrder),
    archived: !!(a && a.archived),
    updatedAt: num(a && a.updatedAt)
  })).filter((a) => a.id && a.name);

  const categories = arr(raw.categories, 300).map((c) => ({
    id: str(c && c.id, 60),
    kind: str(c && c.kind, 12),
    name: str(c && c.name, 40),
    icon: str(c && c.icon, 8),
    color: str(c && c.color, 16),
    sortOrder: num(c && c.sortOrder),      // 分类的拖动排序序号（同类型内递增）
    updatedAt: num(c && c.updatedAt)
  })).filter((c) => c.id && c.name);

  const txs = arr(raw.txs, 20000).map((t) => ({
    id: str(t && t.id, 60),
    type: str(t && t.type, 12),
    amountCents: Math.round(num(t && t.amountCents)),
    accountId: t && t.accountId ? str(t.accountId, 60) : null,
    targetAccountId: t && t.targetAccountId ? str(t.targetAccountId, 60) : null,
    categoryId: t && t.categoryId ? str(t.categoryId, 60) : null,
    date: str(t && t.date, 10),
    note: str(t && t.note, 200),
    createdAt: num(t && t.createdAt),
    updatedAt: num(t && t.updatedAt)
  })).filter((t) => t.id && t.date);

  const assets = arr(raw.assets, 3000).map((a) => ({
    id: str(a && a.id, 60),
    name: str(a && a.name, 60),
    categoryId: a && a.categoryId ? str(a.categoryId, 60) : null,
    purchaseCents: Math.round(num(a && a.purchaseCents)),
    extraCents: Math.round(num(a && a.extraCents)),
    purchasedOn: str(a && a.purchasedOn, 10),
    startedOn: a && a.startedOn ? str(a.startedOn, 10) : null,
    endedOn: a && a.endedOn ? str(a.endedOn, 10) : null,
    status: str(a && a.status, 12),
    mode: str(a && a.mode, 12),
    manualCents: a && a.manualCents != null ? Math.round(num(a.manualCents)) : null,
    annualBp: Math.round(num(a && a.annualBp)),
    salvageCents: Math.round(num(a && a.salvageCents)),
    targetDays: a && a.targetDays != null ? Math.round(num(a.targetDays)) : null,
    soldCents: a && a.soldCents != null ? Math.round(num(a.soldCents)) : null,
    note: str(a && a.note, 200),
    createdAt: num(a && a.createdAt),
    updatedAt: num(a && a.updatedAt)
  })).filter((a) => a.id && a.name);

  // 删除墓碑：每条只留 k/id/at，用来告诉别的设备「这条是被删掉的，别再塞回来」
  const tombstones = arr(raw.tombstones, 8000).map((t) => ({
    k: str(t && t.k, 16),
    id: str(t && t.id, 60),
    at: num(t && t.at)
  })).filter((t) => t.id && ['accounts', 'categories', 'txs', 'assets'].includes(t.k));

  return {
    accounts, categories, txs, assets,
    privacy: !!raw.privacy,
    budgetCents: Math.round(num(raw.budgetCents)),
    settingsAt: num(raw.settingsAt),
    tombstones,
    updatedAt: num(raw.updatedAt)
  };
}

/* ---- 账本按「条」合并 ----
   客户端已经做过一次，这里再做一次是为了兜住并发：
   两台设备几乎同时 POST 时，谁后到都得跟云端已有那份逐条合，而不是整块覆盖。 */
const FIN_KINDS = ['accounts', 'categories', 'txs', 'assets'];

function finSigOf(x) {
  if (!x || typeof x !== 'object') return '';
  const o = {};
  Object.keys(x).sort().forEach((k) => {
    if (k === 'updatedAt' || k === 'at' || k === 'deleted') return;
    o[k] = x[k] === undefined ? null : x[k];
  });
  return JSON.stringify(o);
}
function finAtOf(x) { return Number(x && (x.updatedAt || x.at)) || 0; }
function finPick(a, b) {
  const at = finAtOf(a), bt = finAtOf(b);
  if (at !== bt) return at > bt ? a : b;
  return finSigOf(a) >= finSigOf(b) ? a : b;
}

function mergeFinance(prev, next) {
  const A = prev && typeof prev === 'object' ? prev : null;
  const B = next && typeof next === 'object' ? next : null;
  if (!A) return B;
  if (!B) return A;
  // 这份是刚打开过财务页的初始账本（只有默认账户）：别并进去，否则云端会多出两套
  if (!Number(B.updatedAt) && !B.txs.length && !B.assets.length && !B.tombstones.length) return A;

  const now = Date.now();
  const out = JSON.parse(JSON.stringify(A));
  const tomb = new Map();
  const pushTomb = (t) => {
    if (!t || !t.k || !t.id) return;
    const key = t.k + ':' + t.id, at = Number(t.at) || 0;
    if (!FIN_KINDS.includes(t.k)) return;
    if (!tomb.has(key) || tomb.get(key) < at) tomb.set(key, at);
  };
  (Array.isArray(out.tombstones) ? out.tombstones : []).forEach(pushTomb);
  (Array.isArray(B.tombstones) ? B.tombstones : []).forEach(pushTomb);

  FIN_KINDS.forEach((k) => {
    const m = new Map();
    (Array.isArray(out[k]) ? out[k] : []).forEach((x) => { if (x && x.id) m.set(x.id, x); });
    (Array.isArray(B[k]) ? B[k] : []).forEach((x) => {
      if (!x || !x.id) return;
      const cur = m.get(x.id);
      m.set(x.id, cur ? finPick(cur, x) : x);
    });
    m.forEach((v, id) => {
      const key = k + ':' + id;
      if (!tomb.has(key)) return;
      if (finAtOf(v) > tomb.get(key)) return;
      m.delete(id);
    });
    out[k] = [...m.values()];
  });

  const myAt = Number(out.settingsAt) || 0, theirAt = Number(B.settingsAt) || 0;
  if (theirAt > myAt) {
    out.privacy = !!B.privacy;
    out.budgetCents = Math.round(num(B.budgetCents));
    out.settingsAt = theirAt;
  }
  out.tombstones = [...tomb.entries()]
    .filter(([, at]) => now - at < 120 * 86400000)
    .map(([key, at]) => {
      const i = key.indexOf(':');
      return { k: key.slice(0, i), id: key.slice(i + 1), at };
    })
    .sort((a, b) => (a.k + a.id).localeCompare(b.k + b.id));
  out.updatedAt = Math.max(Number(out.updatedAt) || 0, Number(B.updatedAt) || 0);
  return out;
}

/* 账号级零散状态：待办归档 + 财务账本。
   两块各有自己的版本号（archiveAt / financeAt），合并时分开比，谁也不覆盖谁 */
function safePrefs(row) {
  if (!row || !row.json) return null;
  let v;
  try { v = JSON.parse(row.json); } catch (e) { return null; }
  if (!v || typeof v !== 'object') return null;
  const list = Array.isArray(v.todoArchived)
    ? v.todoArchived.slice(0, 2000).map((a) => ({
        k: str(a && a.k, 300),
        noteId: str(a && a.noteId, 80),
        noteTitle: str(a && a.noteTitle, 200),
        text: str(a && a.text, 400),
        due: Number(a && a.due) || 0,
        doneDate: Number(a && a.doneDate) || 0,
        at: Number(a && a.at) || 0
      })).filter((a) => a.k)
    : [];
  const finance = safeFinance(v.finance);
  // 日程完成标记：uid → 勾选时间。键控白名单，别把乱七八糟的东西存进来
  const calDone = {};
  if (v.calDone && typeof v.calDone === 'object') {
    Object.keys(v.calDone).slice(0, 3000).forEach((k) => {
      const at = Number(v.calDone[k]) || 0;
      const id = str(k, 160);
      if (id && at) calDone[id] = at;
    });
  }
  // 博客发布记录：noteId → { path, url, slug, date, at }
  const blogPublished = {};
  if (v.blogPublished && typeof v.blogPublished === 'object') {
    Object.keys(v.blogPublished).slice(0, 2000).forEach((k) => {
      const r = v.blogPublished[k];
      if (!r || !Number(r.at)) return;
      const id = str(k, 80);
      if (!id) return;
      blogPublished[id] = {
        path: str(r.path, 200),
        url: str(r.url, 300),
        slug: str(r.slug, 100),
        date: str(r.date, 10),     // 原发布日期：下次更新沿用它 + slug，覆盖同一篇
        at: Number(r.at) || 0
      };
    });
  }
  return {
    todoArchived: list,
    archiveAt: Number(v.archiveAt) || 0,
    finance,
    financeAt: Number(v.financeAt) || (finance ? Number(finance.updatedAt) || 0 : 0),
    calDone,
    calDoneAt: Number(v.calDoneAt) || 0,
    blogPublished,
    blogPublishedAt: Number(v.blogPublishedAt) || 0
  };
}

async function readAll(env, uid) {
  const [notesRes, nbsRes, prefsRes] = await env.DB.batch([
    env.DB.prepare('SELECT * FROM notes WHERE user_id = ?1').bind(uid),
    env.DB.prepare('SELECT * FROM notebooks WHERE user_id = ?1').bind(uid),
    // 账号级零散状态（待办归档等）：老账号还没这行，取不到就是空
    env.DB.prepare('SELECT json, updated_at FROM user_prefs WHERE user_id = ?1').bind(uid)
  ]);
  const notes = (notesRes.results || []).map((r) => ({
    id: r.id,
    title: r.title || '',
    body: r.body || '',
    notebookId: r.notebook_id || null,
    tags: safeTags(r.tags),
    trashed: !!r.trashed,
    deleted: !!r.deleted,
    createdAt: r.created_at || 0,
    updatedAt: r.updated_at || 0
  }));
  const notebooks = (nbsRes.results || []).map((r) => ({
    id: r.id,
    name: r.name || '',
    color: r.color || '',
    open: !!r.open,
    deleted: !!r.deleted,
    parentId: r.parent_id || null,     // 二级收纳：指向父笔记本
    order: r.sort_order || 0,
    lock: safeLock(r.lock),            // 笔记本密码锁（salt/hash），没锁就是 null
    updatedAt: r.updated_at || 0
  }));
  return { notes, notebooks, prefs: safePrefs(prefsRes && prefsRes.results && prefsRes.results[0]), serverTime: Date.now() };
}

export async function onRequest({ request, env }) {
  if (request.method === 'OPTIONS') return preflight();

  const user = await currentUser(request, env);
  if (!user) return json({ error: '口令不正确或登录已过期' }, 401);
  if (!env.DB) return json({ error: '还没绑定 D1 数据库（变量名 DB）' }, 503);

  const uid = user.uid;

  try {
    if (request.method === 'GET') return json(await readAll(env, uid));

    if (request.method === 'POST') {
      const body = await request.json().catch(() => ({}));
      const notes = Array.isArray(body.notes) ? body.notes.slice(0, 5000) : [];
      const notebooks = Array.isArray(body.notebooks) ? body.notebooks.slice(0, 500) : [];
      const stmts = [];

      for (const n of notes) {
        if (!n || typeof n.id !== 'string' || !n.id) continue;
        stmts.push(
          env.DB.prepare(
            `INSERT INTO notes (user_id, id, title, body, notebook_id, tags, trashed, deleted, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
             ON CONFLICT(user_id, id) DO UPDATE SET
               title = excluded.title,
               body = excluded.body,
               notebook_id = excluded.notebook_id,
               tags = excluded.tags,
               trashed = excluded.trashed,
               deleted = excluded.deleted,
               updated_at = excluded.updated_at
             -- 彻底删除（墓碑）必须一票通过，且删了就删了：
             --   以前只看时间戳，手机和电脑时钟差几十秒、或另一台还留着旧副本时，
             --   墓碑会被丢掉，下一次拉取这篇又回到回收站（「清空了一会又回来」）。
             -- 现在：墓碑无条件写入；已经是 deleted=1 的行不再被任何 payload 复活。
             WHERE (excluded.deleted = 1 AND notes.deleted = 0)
                OR (excluded.deleted = 0 AND notes.deleted = 0 AND excluded.updated_at > notes.updated_at)`
          ).bind(
            uid,
            str(n.id, 80),
            str(n.title, 500),
            typeof n.body === 'string' ? n.body.slice(0, 400000) : '',
            n.notebookId ? str(n.notebookId, 80) : null,
            JSON.stringify(Array.isArray(n.tags) ? n.tags.slice(0, 20).map((t) => str(t, 60)) : []),
            n.trashed ? 1 : 0,
            n.deleted ? 1 : 0,
            Number(n.createdAt) || Date.now(),
            Number(n.updatedAt) || Date.now()
          )
        );
      }

      for (const nb of notebooks) {
        if (!nb || typeof nb.id !== 'string' || !nb.id) continue;
        // 小程序 / 旧版网页推笔记本时不带 lock 字段：那种情况下必须保留云端已有的锁，
        // 否则一次同步就把密码锁悄悄抹掉了。要拆锁得显式传 lock:null。
        const hasLock = Object.prototype.hasOwnProperty.call(nb, 'lock') ? 1 : 0;
        stmts.push(
          env.DB.prepare(
            `INSERT INTO notebooks (user_id, id, name, color, open, deleted, parent_id, sort_order, updated_at, lock)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
             ON CONFLICT(user_id, id) DO UPDATE SET
               name = excluded.name,
               color = excluded.color,
               open = excluded.open,
               deleted = excluded.deleted,
               parent_id = excluded.parent_id,
               sort_order = excluded.sort_order,
               updated_at = excluded.updated_at,
               lock = CASE WHEN ?11 = 1 THEN excluded.lock ELSE notebooks.lock END
             WHERE excluded.updated_at >= notebooks.updated_at`
          ).bind(
            uid,
            str(nb.id, 80),
            str(nb.name, 120),
            /^#[0-9a-fA-F]{3,8}$/.test(nb.color || '') ? nb.color : '',
            nb.open === false ? 0 : 1,
            nb.deleted ? 1 : 0,
            nb.parentId ? str(nb.parentId, 80) : null,
            Number(nb.order) || 0,
            Number(nb.updatedAt) || 0,
            safeLock(nb.lock) ? JSON.stringify(safeLock(nb.lock)) : null,
            hasLock
          )
        );
      }

      /* 账号级整块状态（待办归档 / 财务账本）：两块各有版本号，
         先读旧行按块合并再整行写回 —— 只改待办不会把财务冲掉，反过来也一样 */
      const rawPrefs = (body.prefs && typeof body.prefs === 'object') ? body.prefs : null;
      if (rawPrefs) {
        const inPrefs = safePrefs({ json: JSON.stringify(rawPrefs), updated_at: 0 });
        const prevRow = await env.DB.prepare('SELECT json, updated_at FROM user_prefs WHERE user_id = ?1').bind(uid).first();
        const prev = safePrefs(prevRow) || { todoArchived: [], archiveAt: 0, finance: null, financeAt: 0 };

        const inTodo = Number(inPrefs && inPrefs.archiveAt) || 0;
        const inFin = Number(inPrefs && inPrefs.financeAt) || 0;
        // 没带版本号（inX === 0）说明这台设备这一块是空的：别拿空去盖掉云端已有的
        const useTodo = inTodo > 0 ? inTodo >= (prev.archiveAt || 0) : !prev.archiveAt;
        // 财务不再比整块时间戳，改逐条合并：后到的设备也只会补上自己那几条，
        // 不会把对方刚记的流水冲掉
        const mergeF = (inPrefs && inPrefs.finance)
          ? mergeFinance(prev.finance, inPrefs.finance)
          : prev.finance;
        const finAt = Math.max(
          inFin,
          Number(prev.financeAt) || 0,
          Number(mergeF && mergeF.updatedAt) || 0
        );

        // 日程完成标记也是整块：哪边的表更新用哪边的（取消勾选才会真的传出去）
        const inCal = Number(inPrefs && inPrefs.calDoneAt) || 0;
        const useCal = inCal > 0 ? inCal >= (prev.calDoneAt || 0) : !prev.calDoneAt;

        // 博客发布记录同样是整块
        const inBlog = Number(inPrefs && inPrefs.blogPublishedAt) || 0;
        const useBlog = inBlog > 0 ? inBlog >= (prev.blogPublishedAt || 0) : !prev.blogPublishedAt;

        const merged = {
          todoArchived: useTodo ? (inPrefs.todoArchived || []) : prev.todoArchived,
          archiveAt: Math.max(inTodo, prev.archiveAt || 0),
          finance: mergeF,
          financeAt: finAt,
          calDone: useCal ? (inPrefs.calDone || {}) : prev.calDone,
          calDoneAt: Math.max(inCal, prev.calDoneAt || 0),
          blogPublished: useBlog ? (inPrefs.blogPublished || {}) : prev.blogPublished,
          blogPublishedAt: Math.max(inBlog, prev.blogPublishedAt || 0)
        };
        const at = Math.max(merged.archiveAt || 0, merged.financeAt || 0, merged.calDoneAt || 0, merged.blogPublishedAt || 0);
        if (at > 0) {
          stmts.push(
            env.DB.prepare(
              `INSERT INTO user_prefs (user_id, json, updated_at) VALUES (?1, ?2, ?3)
               ON CONFLICT(user_id) DO UPDATE SET
                 json = excluded.json,
                 updated_at = excluded.updated_at`
            ).bind(uid, JSON.stringify(merged), at)
          );
        }
      }

      if (stmts.length) await env.DB.batch(stmts);
      return json(await readAll(env, uid));
    }

    return json({ error: 'Method not allowed' }, 405);
  } catch (err) {
    return json({ error: String((err && err.message) || err) }, 500);
  }
}
