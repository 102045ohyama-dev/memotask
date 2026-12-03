// IndexedDB を使った端末内ストレージ。
// 将来のクラウド同期を見据えて、各アイテムは次の形を持つ:
//   { id, type: 'note'|'task', title, body, group, tags[], due, done,
//     doneAt, plan, planAt, createdAt, updatedAt, deleted }
// - id はUUID(端末間で衝突しない)
// - 削除は deleted=true の「論理削除」(同期時に削除を他端末へ伝えるため)
// - updatedAt で新しい方を採用する(Last-Write-Wins)

const DB_NAME = 'memotask';
const DB_VERSION = 1;
const STORE = 'items';

let dbPromise;

function openDB() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE)) {
          const store = db.createObjectStore(STORE, { keyPath: 'id' });
          store.createIndex('updatedAt', 'updatedAt');
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return dbPromise;
}

async function run(mode, fn) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, mode);
    const store = tx.objectStore(STORE);
    const result = fn(store);
    tx.oncomplete = () => resolve(result && 'result' in result ? result.result : undefined);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

export function uuid() {
  if (crypto.randomUUID) return crypto.randomUUID();
  // http(LAN)など安全でない接続では randomUUID が無いので代替
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export function normalize(item) {
  const now = Date.now();
  return {
    id: String(item.id || uuid()),
    type: item.type === 'task' ? 'task' : 'note',
    title: String(item.title ?? ''),
    body: String(item.body ?? ''),
    // 分類(企業名など)。1つだけ持てる。'' は分類なし
    group: String(item.group ?? '').trim().slice(0, 60),
    tags: Array.isArray(item.tags) ? [...new Set(item.tags.map(String).filter(Boolean))] : [],
    due: typeof item.due === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(item.due) ? item.due : null,
    done: !!item.done,
    doneAt: item.done && Number(item.doneAt) ? Number(item.doneAt) : null,
    // 予定: 'today'(今日やる) | 'week'(今週やる) | null。planAt は振り分けた日 'YYYY-MM-DD'
    plan: item.plan === 'today' || item.plan === 'week' ? item.plan : null,
    planAt: typeof item.planAt === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(item.planAt) ? item.planAt : null,
    createdAt: Number(item.createdAt) || now,
    updatedAt: Number(item.updatedAt) || now,
    deleted: !!item.deleted,
  };
}

/** 論理削除済みも含めた全件 */
export function getAll() {
  return run('readonly', (s) => s.getAll());
}

export function put(item) {
  return run('readwrite', (s) => { s.put(item); });
}

export function putMany(items) {
  return run('readwrite', (s) => { for (const it of items) s.put(it); });
}

/** 中身が空のまま閉じられたアイテムなど、同期前のものだけ物理削除する */
export function hardDelete(id) {
  return run('readwrite', (s) => { s.delete(id); });
}

/**
 * 外部データ(バックアップJSONや、将来はサーバー)を取り込む。
 * 同じidなら updatedAt が新しい方を採用。採用した件数を返す。
 */
export async function merge(incoming) {
  const current = new Map((await getAll()).map((it) => [it.id, it]));
  const winners = [];
  for (const raw of incoming) {
    const it = normalize(raw);
    const mine = current.get(it.id);
    if (!mine || it.updatedAt > mine.updatedAt) winners.push(it);
  }
  if (winners.length) await putMany(winners);
  return winners.length;
}
