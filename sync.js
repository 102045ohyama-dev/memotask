// Supabase を使った自動同期。
// - ログインはメールアドレスとパスワード。一度ログインすれば端末に記憶される
// - 書いた内容は少し待ってから送信、アプリを開いた時・戻った時・30秒ごとに受信
// - 同じものが両方で変わっていたら、更新が新しい方を残す(サーバー側でも古い書き込みは無視)
// ライブラリは使わず、Supabase の REST API を直接呼んでいる。

import { SUPABASE_URL, SUPABASE_ANON_KEY } from './config.js';
import * as db from './db.js';

const SESSION_KEY = 'memotask:sync';
const DIRTY_KEY = 'memotask:dirty';
const PAGE = 500;

let session = readJSON(SESSION_KEY, null); // { email, userId, access, refresh, expiresAt, lastRev, lastSyncAt }
const dirty = new Map(Object.entries(readJSON(DIRTY_KEY, {}))); // id -> 送りたい版の updatedAt

let status = { state: session ? 'idle' : 'off', message: '' };
let running = null;
let again = false;
let timer = null;
const hooks = { beforeSync: async () => {}, onRemote: () => {}, onStatus: () => {} };

function readJSON(key, fallback) {
  try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; }
}
function saveSession() {
  if (session) localStorage.setItem(SESSION_KEY, JSON.stringify(session));
  else localStorage.removeItem(SESSION_KEY);
}
function saveDirty() {
  localStorage.setItem(DIRTY_KEY, JSON.stringify(Object.fromEntries(dirty)));
}
function setStatus(state, message = '') {
  status = { state, message };
  hooks.onStatus(getStatus());
}

export const configured = Boolean(SUPABASE_URL && SUPABASE_ANON_KEY);
export const signedIn = () => Boolean(session?.refresh);
export function getStatus() {
  return { ...status, email: session?.email || '', lastSyncAt: session?.lastSyncAt || null, pending: dirty.size };
}

/** app.js から: 同期前に入力中の内容を保存する処理、受信時・状態変化時の処理を渡す */
export function setHooks(h) { Object.assign(hooks, h); }

/** 保存したアイテムを「送信待ち」にする */
export function markDirty(items) {
  if (!items.length) return;
  for (const it of items) dirty.set(it.id, Math.max(dirty.get(it.id) || 0, it.updatedAt));
  saveDirty();
  if (signedIn()) schedule(1500);
}

export function schedule(ms = 0) {
  if (!signedIn()) return;
  clearTimeout(timer);
  timer = setTimeout(() => { syncNow().catch(() => {}); }, ms);
}

/* ---------- 通信 ---------- */

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

async function call(path, { method = 'GET', body, headers = {}, auth = true } = {}) {
  const h = { apikey: SUPABASE_ANON_KEY, ...headers };
  if (body !== undefined) h['Content-Type'] = 'application/json';
  if (auth) h.Authorization = `Bearer ${await accessToken()}`;
  const res = await fetch(SUPABASE_URL + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  if (!res.ok) {
    const msg = data?.msg || data?.error_description || data?.message || data?.error || `エラー ${res.status}`;
    throw new HttpError(res.status, msg);
  }
  return data;
}

function storeTokens(t) {
  session = {
    ...session,
    access: t.access_token,
    refresh: t.refresh_token,
    expiresAt: Date.now() + (t.expires_in || 3600) * 1000,
    userId: t.user?.id || session?.userId,
    email: t.user?.email || session?.email,
  };
  saveSession();
}

async function accessToken() {
  if (!session?.refresh) throw new HttpError(401, 'ログインしていません');
  if (Date.now() < session.expiresAt - 60e3) return session.access;
  try {
    storeTokens(await call('/auth/v1/token?grant_type=refresh_token', {
      method: 'POST', body: { refresh_token: session.refresh }, auth: false,
    }));
  } catch (err) {
    if (err.status === 400 || err.status === 401) {
      session = null;
      saveSession();
      setStatus('off', 'ログインの期限が切れました。もう一度ログインしてください');
    }
    throw err;
  }
  return session.access;
}

/* ---------- ログイン ---------- */

const AUTH_ERRORS = {
  'Invalid login credentials': 'メールアドレスかパスワードが違います',
  'User already registered': 'このメールアドレスは登録済みです。「ログイン」を押してください',
  'Signups not allowed for this instance': '新しい登録は受け付けていません。登録済みのメールアドレスで「ログイン」してください',
  'Email not confirmed': 'メールアドレスの確認が済んでいません。届いた確認メールのリンクを開いてから、もう一度「ログイン」を押してください',
  'rate limit': 'メールの送信回数の上限に達しました。1時間ほど待ってからもう一度試してください',
};

/** メールアドレスとパスワードでログイン(create=true なら新規登録) */
export async function signIn(email, password, { create = false } = {}) {
  let t;
  try {
    t = create
      ? await call('/auth/v1/signup', { method: 'POST', body: { email, password }, auth: false })
      : await call('/auth/v1/token?grant_type=password', { method: 'POST', body: { email, password }, auth: false });
  } catch (err) {
    const known = Object.entries(AUTH_ERRORS).find(([k]) => err.message.includes(k));
    if (known) err.message = known[1];
    else if (/password/i.test(err.message) && /(6|characters|weak)/i.test(err.message)) err.message = 'パスワードは6文字以上にしてください';
    throw err;
  }
  // 新規登録で確認メールが必要な設定のときは、まだログインしない
  if (!t?.access_token) {
    if (create) return { needsConfirm: true };
    throw new Error('ログインできませんでした');
  }
  session = { email, lastRev: 0, lastSyncAt: null };
  storeTokens(t);
  // この端末にすでにあるデータも全部送る
  for (const it of await db.getAll()) dirty.set(it.id, it.updatedAt);
  saveDirty();
  setStatus('idle');
  await syncNow();
}

export async function signOut() {
  try { if (session?.access) await call('/auth/v1/logout', { method: 'POST' }); } catch { /* 無視 */ }
  session = null;
  saveSession();
  dirty.clear();
  saveDirty();
  setStatus('off');
}

/* ---------- 同期本体 ---------- */

export function syncNow() {
  if (!signedIn()) return Promise.resolve();
  if (running) { again = true; return running; }
  running = (async () => {
    try {
      do {
        again = false;
        setStatus('syncing');
        await hooks.beforeSync();
        await push();
        await pull();
        session.lastSyncAt = Date.now();
        saveSession();
      } while (again);
      setStatus('idle');
    } catch (err) {
      if (!signedIn()) return;
      const offline = err instanceof TypeError || !navigator.onLine;
      setStatus(offline ? 'offline' : 'error', offline ? 'オフラインです。つながったら自動で同期します' : err.message);
      throw err;
    } finally {
      running = null;
    }
  })();
  return running;
}

async function push() {
  if (!dirty.size) return;
  const all = new Map((await db.getAll()).map((it) => [it.id, it]));
  const items = [];
  for (const id of [...dirty.keys()]) {
    const it = all.get(id);
    if (it) items.push(it);
    else dirty.delete(id); // 端末内で消えたもの(空のまま閉じたメモなど)は送らない
  }
  for (let i = 0; i < items.length; i += PAGE) {
    const batch = items.slice(i, i + PAGE);
    await call('/rest/v1/items?on_conflict=user_id,id', {
      method: 'POST',
      headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
      body: batch.map((it) => ({ user_id: session.userId, id: it.id, data: it, updated_at: it.updatedAt })),
    });
    for (const it of batch) {
      if (it.updatedAt >= (dirty.get(it.id) || 0)) dirty.delete(it.id);
    }
    saveDirty();
  }
}

async function pull() {
  const changed = [];
  for (;;) {
    const rows = await call(`/rest/v1/items?select=data,rev&rev=gt.${session.lastRev || 0}&order=rev.asc&limit=${PAGE}`);
    if (!rows.length) break;
    changed.push(...await db.merge(rows.map((r) => r.data)));
    session.lastRev = rows[rows.length - 1].rev;
    saveSession();
    if (rows.length < PAGE) break;
  }
  if (changed.length) hooks.onRemote(changed);
}
