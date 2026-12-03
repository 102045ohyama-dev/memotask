import * as db from './db.js';
import * as sync from './sync.js';
import { renderMarkdown, toggleCheckboxLine, escapeHtml } from './markdown.js';

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => [...document.querySelectorAll(sel)];

const VIEW_TITLES = { today: '今日やること', week: '今週やること', all: 'すべて', note: 'メモ', task: 'タスク' };
const TASK_VIEWS = ['today', 'week', 'task'];
const PREFS_KEY = 'memotask:prefs';

const state = {
  items: [],          // 論理削除済みも含む
  view: 'today',      // 'today' | 'week' | 'all' | 'note' | 'task'
  taskFilter: 'open', // 'open' | 'done' | 'all'
  tag: null,
  query: '',
  selectedId: null,
  preview: false,
  date: null,         // カレンダーで選んだ日 'YYYY-MM-DD'
  calYear: new Date().getFullYear(),
  calMonth: new Date().getMonth(), // 0-11
  showCal: false,     // iPhone幅でカレンダーを出すか
  group: null,        // 分類での絞り込み(null=すべて)
  groupBy: true,      // 一覧を分類の見出しでまとめるか
  collapsed: [],      // 折りたたんだ分類
};

/* ---------- 保存(入力中は少し待ってからまとめて保存) ---------- */

const pending = new Map();
let saveTimer = null;

function scheduleSave(item) {
  pending.set(item.id, item);
  setSaveState('編集中…');
  clearTimeout(saveTimer);
  saveTimer = setTimeout(flushSaves, 400);
}

async function flushSaves() {
  clearTimeout(saveTimer);
  if (!pending.size) return;
  const items = [...pending.values()];
  pending.clear();
  try {
    await db.putMany(items);
    setSaveState('保存済み');
    sync.markDirty(items);
  } catch (err) {
    console.error(err);
    setSaveState('保存に失敗しました');
    items.forEach((it) => pending.set(it.id, it));
  }
}

function setSaveState(text) {
  $('#save-state').textContent = text;
}

/* ---------- データ操作 ---------- */

const alive = () => state.items.filter((it) => !it.deleted);
const findItem = (id) => state.items.find((it) => it.id === id);
const current = () => (state.selectedId ? findItem(state.selectedId) : null);

function touch(item, patch) {
  if (!item) return;
  Object.assign(item, patch, { updatedAt: Date.now() });
  scheduleSave(item);
}

function setDone(item, done) {
  touch(item, { done, doneAt: done ? Date.now() : null });
}

function setPlan(item, plan) {
  touch(item, { plan, planAt: plan ? ymd(new Date()) : null });
}

function isEmpty(it) {
  return !it.title.trim() && !it.body.trim() && !it.tags.length && !it.due;
}

function createItem(type, fields = {}) {
  const item = db.normalize({ id: db.uuid(), type, ...fields });
  state.items.push(item);
  // 空のまま作ったものは、何か書かれた時に保存処理から送信される
  db.put(item).then(() => { if (!isEmpty(item)) sync.markDirty([item]); });
  return item;
}

/** タグ名から決まる色相(0-359)。同じタグはいつも同じ色になる */
function tagHue(tag) {
  let h = 0;
  for (const ch of tag) h = (h * 31 + ch.codePointAt(0)) % 360;
  return h;
}

/* ---------- テーマ ---------- */

const THEMES = ['standard', 'warm', 'minimal', 'pop'];

function applyTheme(theme) {
  if (!THEMES.includes(theme)) theme = 'standard';
  state.theme = theme;
  document.documentElement.dataset.theme = theme;
  for (const b of $$('[data-theme-choice]')) b.classList.toggle('active', b.dataset.themeChoice === theme);
  // iPhoneのステータスバーなどの色も背景に合わせる
  const bg = getComputedStyle(document.documentElement).getPropertyValue('--bg').trim();
  for (const m of $$('meta[name="theme-color"]')) m.content = bg;
}

function parseTags(text) {
  return [...new Set(
    text.split(/[\s,、，]+/).map((t) => t.replace(/^#/, '').trim()).filter(Boolean),
  )];
}

/* ---------- 日付 ---------- */

const pad = (n) => String(n).padStart(2, '0');
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const WEEK = ['日', '月', '火', '水', '木', '金', '土'];

/** 今日から期限までの日数(過ぎていればマイナス) */
function daysUntil(due) {
  const [y, m, d] = due.split('-').map(Number);
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  return Math.round((new Date(y, m - 1, d) - today) / 864e5);
}

/** 期限の表示。例: 「今日まで」「明日まで」「12/5(土)・あと3日」「12/1(火)・1日超過」 */
function dueLabel(due, done = false) {
  const [y, m, d] = due.split('-').map(Number);
  let date = `${m}/${d}(${WEEK[new Date(y, m - 1, d).getDay()]})`;
  if (y !== new Date().getFullYear()) date = `${y}/${date}`;
  if (done) return { text: date, cls: '' };
  const days = daysUntil(due);
  if (days < 0) return { text: `${date}・${-days}日超過`, cls: 'overdue' };
  if (days === 0) return { text: '今日まで', cls: 'today' };
  if (days === 1) return { text: '明日まで', cls: 'soon' };
  return { text: `${date}・あと${days}日`, cls: days <= 3 ? 'soon' : '' };
}

/** 編集画面の期限欄の横に出す残り日数 */
function remainingText(due) {
  const days = daysUntil(due);
  if (days < 0) return { text: `${-days}日超過`, cls: 'overdue' };
  if (days === 0) return { text: '今日まで', cls: 'today' };
  return { text: `あと${days}日`, cls: days <= 3 ? 'soon' : '' };
}

/** その週の月曜日 'YYYY-MM-DD' */
function weekStart(d = new Date()) {
  const x = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  x.setDate(x.getDate() - ((x.getDay() + 6) % 7));
  return ymd(x);
}

function weekRangeLabel() {
  const [y, m, d] = weekStart().split('-').map(Number);
  const end = new Date(y, m - 1, d + 6);
  return `${m}/${d}(月)〜${end.getMonth() + 1}/${end.getDate()}(日)`;
}

/**
 * 今日/今週リストに入るか。
 * 未完了なら日をまたいでも残り(持ち越し)、完了したものは今日(今週)完了した分だけ表示。
 */
function inPlan(it, plan) {
  if (it.type !== 'task' || it.plan !== plan) return false;
  if (!it.done) return true;
  if (!it.doneAt) return false;
  const doneDay = ymd(new Date(it.doneAt));
  return plan === 'today' ? doneDay === ymd(new Date()) : doneDay >= weekStart();
}

/** 前の日(週)から持ち越しているか */
function isCarriedOver(it) {
  if (it.done || !it.planAt) return false;
  if (it.plan === 'today') return it.planAt < ymd(new Date());
  if (it.plan === 'week') return it.planAt < weekStart();
  return false;
}

function inView(it, view) {
  if (view === 'all') return true;
  if (view === 'today' || view === 'week') return inPlan(it, view);
  return it.type === view;
}

function formatDateTime(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function relativeTime(ms) {
  const diff = Date.now() - ms;
  if (diff < 60e3) return 'たった今';
  if (diff < 3600e3) return `${Math.floor(diff / 60e3)}分前`;
  const d = new Date(ms);
  if (ymd(d) === ymd(new Date())) return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

/* ---------- 絞り込み ---------- */

function visibleItems() {
  let list = alive();
  if (state.date) {
    // 日付を選んでいる時は、その日が期限のタスクを完了済みも含めて表示
    list = list.filter((it) => it.type === 'task' && it.due === state.date);
  } else {
    list = list.filter((it) => inView(it, state.view));
  }
  if (!state.date && state.view === 'task' && state.taskFilter !== 'all') {
    const wantDone = state.taskFilter === 'done';
    list = list.filter((it) => it.done === wantDone);
  }
  if (state.group !== null) list = list.filter((it) => it.group === state.group);
  if (state.tag) list = list.filter((it) => it.tags.includes(state.tag));

  const terms = state.query.toLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length) {
    list = list.filter((it) => {
      const hay = `${it.title}\n${it.body}\n${it.group}\n${it.tags.map((t) => '#' + t).join(' ')}`.toLowerCase();
      return terms.every((t) => hay.includes(t));
    });
  }

  if (TASK_VIEWS.includes(state.view) || state.date) {
    // 未完了 → 持ち越し → 期限が近い順(期限なしは後ろ) → 作成順
    const planView = state.view === 'today' || state.view === 'week';
    list.sort((a, b) =>
      (a.done - b.done) ||
      (planView ? isCarriedOver(b) - isCarriedOver(a) : 0) ||
      ((a.due || '9999') < (b.due || '9999') ? -1 : (a.due || '9999') > (b.due || '9999') ? 1 : 0) ||
      (planView ? a.createdAt - b.createdAt : b.updatedAt - a.updatedAt));
  } else {
    list.sort((a, b) => b.updatedAt - a.updatedAt);
  }
  return list;
}

/** 全分類と、今の表示での件数(完了済みタスクは数えない) */
function allGroups() {
  const counts = new Map();
  for (const it of alive()) {
    if (!it.group) continue;
    if (!counts.has(it.group)) counts.set(it.group, 0);
    if (inView(it, state.view) && !(it.type === 'task' && it.done)) counts.set(it.group, counts.get(it.group) + 1);
  }
  return [...counts.entries()].sort((a, b) => a[0].localeCompare(b[0], 'ja'));
}

function allTags() {
  const counts = new Map();
  for (const it of alive()) {
    if (!inView(it, state.view)) continue;
    for (const t of it.tags) counts.set(t, (counts.get(t) || 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'ja'));
}

/* ---------- 描画 ---------- */

function render() {
  renderNav();
  renderFilters();
  renderList();
  renderEditor();
}

function renderNav() {
  for (const btn of $$('.nav-btn[data-view]')) {
    btn.classList.toggle('active', btn.dataset.view === state.view);
  }
  const items = alive();
  const openIn = (plan) => items.filter((i) => inPlan(i, plan) && !i.done).length || '';
  $('[data-count="today"]').textContent = openIn('today');
  $('[data-count="week"]').textContent = openIn('week');
  $('[data-count="all"]').textContent = items.length || '';
  $('[data-count="note"]').textContent = items.filter((i) => i.type === 'note').length || '';
  $('[data-count="task"]').textContent = items.filter((i) => i.type === 'task' && !i.done).length || '';
  $('#view-title').dataset.view = state.date ? 'date' : state.view;
  $('#view-title').textContent = (state.date ? dateTitle(state.date) : VIEW_TITLES[state.view]) + (state.tag ? ` #${state.tag}` : '');
  $('#new-note').hidden = TASK_VIEWS.includes(state.view);
  $('#new-task').hidden = state.view === 'note';
  renderProgress();
}

/** 今日/今週ビューの「日付・進み具合」行 */
function renderProgress() {
  const sub = $('#view-sub');
  const plan = state.view;
  if (state.date || (plan !== 'today' && plan !== 'week')) { sub.hidden = true; return; }
  const list = alive().filter((i) => inPlan(i, plan) && (state.group === null || i.group === state.group));
  const done = list.filter((i) => i.done).length;
  const label = plan === 'today' ? dateTitle(ymd(new Date())) : weekRangeLabel();
  sub.hidden = false;
  sub.innerHTML = `<span>${label}</span>${list.length
    ? `<span class="progress"><span class="bar"><span style="width:${Math.round((done / list.length) * 100)}%"></span></span>${done} / ${list.length} 完了</span>`
    : ''}`;
}

function renderFilters() {
  $('#task-filter').hidden = state.view !== 'task' || !!state.date;
  $('#quick-add').hidden = !TASK_VIEWS.includes(state.view);
  renderGroups();
  $('#date-filter').hidden = !state.date && state.group === null;
  $('#date-chip').hidden = !state.date;
  if (state.date) $('#date-chip').textContent = `${dateTitle(state.date)} ×`;
  $('#group-chip').hidden = state.group === null;
  if (state.group !== null) $('#group-chip').textContent = `${state.group} ×`;
  $('#quick-add-input').placeholder = state.date
    ? `${dateTitle(state.date)}のタスクを追加…`
    : state.view === 'today' ? '今日やることを追加…  @企業名 #タグ'
      : state.view === 'week' ? '今週やることを追加…  @企業名 #タグ'
        : 'タスクを追加…  @企業名 #タグ も書けます';
  $('#cal-mobile').hidden = !state.showCal;
  $('#toggle-cal').classList.toggle('active', state.showCal);
  for (const chip of $$('#task-filter .chip')) {
    chip.classList.toggle('active', chip.dataset.filter === state.taskFilter);
  }

  const tags = allTags();
  if (state.tag && !tags.some(([t]) => t === state.tag)) state.tag = null;
  const box = $('#tag-chips');
  box.hidden = !tags.length;
  box.innerHTML = tags
    .map(([t, n]) => `<button class="chip tag ${t === state.tag ? 'active' : ''}" data-tag="${escapeHtml(t)}" style="--tag-h:${tagHue(t)}">#${escapeHtml(t)} <small>${n}</small></button>`)
    .join('');
}

let groupedView = false; // 見出しでまとめて表示中か(一覧の分類ラベルを省くため)

function renderList() {
  const list = visibleItems();
  const ul = $('#list');
  groupedView = state.groupBy && state.group === null && list.some((it) => it.group);

  if (groupedView) {
    const buckets = new Map();
    for (const it of list) {
      if (!buckets.has(it.group)) buckets.set(it.group, []);
      buckets.get(it.group).push(it);
    }
    // 分類名順、「分類なし」は最後
    const keys = [...buckets.keys()].sort((a, b) => (!a) - (!b) || a.localeCompare(b, 'ja'));
    ul.innerHTML = keys.map((k) => {
      const items = buckets.get(k);
      const collapsed = state.collapsed.includes(k);
      const open = items.filter((it) => !(it.type === 'task' && it.done)).length;
      return `<li class="group-head${collapsed ? ' collapsed' : ''}${k ? '' : ' none'}" data-group-head="${escapeHtml(k)}" style="--tag-h:${tagHue(k)}">
          <span class="chev" aria-hidden="true"></span>
          <span class="gdot" aria-hidden="true"></span>
          <span class="gname">${k ? escapeHtml(k) : '分類なし'}</span>
          <span class="gcount">${open}</span>
        </li>${collapsed ? '' : items.map(listItemHtml).join('')}`;
    }).join('');
  } else {
    ul.innerHTML = list.map(listItemHtml).join('');
  }
  renderCalendar();

  const empty = $('#list-empty');
  empty.hidden = list.length > 0;
  if (!list.length) {
    empty.textContent = state.query || state.tag
      ? '条件に合うものがありません'
      : state.date
        ? 'この日が期限のタスクはありません'
        : state.view === 'today' ? '今日やることはまだありません。上の欄から追加できます'
        : state.view === 'week' ? '今週やることはまだありません。上の欄から追加できます'
        : state.view === 'task'
        ? (state.taskFilter === 'done' ? '完了したタスクはまだありません' : '未完了のタスクはありません 🎉')
        : 'まだ何もありません。「＋」から作成しましょう';
  }
}

/* ---------- 分類 ---------- */

function renderGroups() {
  const groups = allGroups();
  if (state.group !== null && !groups.some(([g]) => g === state.group)) state.group = null;

  // PC: サイドバー
  const side = $('#side-groups');
  side.hidden = !groups.length;
  side.innerHTML = `<div class="side-head">分類</div>` + groups.map(([g, n]) =>
    `<button class="group-btn${g === state.group ? ' active' : ''}" data-group="${escapeHtml(g)}" style="--tag-h:${tagHue(g)}">
      <span class="gdot" aria-hidden="true"></span><span class="gname">${escapeHtml(g)}</span><span class="count">${n || ''}</span>
    </button>`).join('');

  // iPhone幅: 一覧上部のチップ
  const chips = $('#group-chips');
  chips.hidden = !groups.length;
  chips.innerHTML = groups.map(([g, n]) =>
    `<button class="chip group${g === state.group ? ' active' : ''}" data-group="${escapeHtml(g)}" style="--tag-h:${tagHue(g)}"><span class="gdot" aria-hidden="true"></span>${escapeHtml(g)} <small>${n || ''}</small></button>`).join('');

  // 見出しでまとめる切替(分類が1つ以上ある時だけ)
  $('#toggle-group').hidden = !groups.length;
  $('#toggle-group').classList.toggle('active', state.groupBy);
}

function onGroupClick(e) {
  const b = e.target.closest('[data-group]');
  if (!b) return;
  state.group = state.group === b.dataset.group ? null : b.dataset.group;
  state.tag = null;
  render();
  $('#list').scrollTop = 0;
}

/* ---------- ミニカレンダー ---------- */

function dateTitle(date) {
  const [y, m, d] = date.split('-').map(Number);
  const prefix = y !== new Date().getFullYear() ? `${y}年` : '';
  return `${prefix}${m}月${d}日(${WEEK[new Date(y, m - 1, d).getDay()]})`;
}

function calendarHtml() {
  const y = state.calYear;
  const m = state.calMonth;
  const today = ymd(new Date());
  const startWeekday = new Date(y, m, 1).getDay();
  const daysInMonth = new Date(y, m + 1, 0).getDate();

  // 日ごとの期限付きタスク数
  const perDay = new Map();
  for (const it of alive()) {
    if (it.type !== 'task' || !it.due) continue;
    const c = perDay.get(it.due) || { open: 0, total: 0 };
    c.total++;
    if (!it.done) c.open++;
    perDay.set(it.due, c);
  }

  let cells = WEEK.map((w, i) => `<span class="cal-wd${i === 0 ? ' sun' : i === 6 ? ' sat' : ''}">${w}</span>`).join('');
  for (let i = 0; i < startWeekday; i++) cells += '<span></span>';
  for (let d = 1; d <= daysInMonth; d++) {
    const date = `${y}-${pad(m + 1)}-${pad(d)}`;
    const wd = (startWeekday + d - 1) % 7;
    const c = perDay.get(date);
    const cls = ['cal-day'];
    if (wd === 0) cls.push('sun');
    if (wd === 6) cls.push('sat');
    if (date === today) cls.push('today');
    if (date === state.date) cls.push('selected');
    if (c?.open) cls.push('has', date < today ? 'overdue' : '');
    else if (c) cls.push('has', 'all-done');
    const title = c ? `${m + 1}/${d} 未完了${c.open}件 / 全${c.total}件` : `${m + 1}/${d}`;
    cells += `<button class="${cls.join(' ').trim()}" data-date="${date}" title="${title}">${d}</button>`;
  }

  return `<div class="cal-head">
      <button class="cal-nav" data-nav="-1" aria-label="前の月">‹</button>
      <button class="cal-title" data-nav="0" title="今月に戻る">${y}年${m + 1}月</button>
      <button class="cal-nav" data-nav="1" aria-label="次の月">›</button>
    </div>
    <div class="cal-grid">${cells}</div>`;
}

function renderCalendar() {
  const html = calendarHtml();
  // PCはサイドバー、iPhone幅は一覧の上(表示中のみ)
  if (!isMobile()) $('#cal-side').innerHTML = html;
  else if (state.showCal) $('#cal-mobile').innerHTML = html;
}

function onCalendarClick(e) {
  const nav = e.target.closest('[data-nav]');
  if (nav) {
    const step = Number(nav.dataset.nav);
    if (step === 0) {
      const now = new Date();
      state.calYear = now.getFullYear();
      state.calMonth = now.getMonth();
    } else {
      const d = new Date(state.calYear, state.calMonth + step, 1);
      state.calYear = d.getFullYear();
      state.calMonth = d.getMonth();
    }
    renderCalendar();
    return;
  }
  const day = e.target.closest('[data-date]');
  if (!day) return;
  if (state.date === day.dataset.date) {
    state.date = null;
  } else {
    state.date = day.dataset.date;
    if (state.view !== 'task') {
      state.view = 'task';
      savePrefs();
      const it = current();
      if (it && it.type !== 'task') closeEditor();
    }
  }
  state.tag = null;
  render();
  $('#list').scrollTop = 0;
}

function listItemHtml(it) {
  const selected = it.id === state.selectedId ? ' selected' : '';
  const groupPill = it.group && !groupedView && state.group === null
    ?`<span class="group-pill" style="--tag-h:${tagHue(it.group)}">${escapeHtml(it.group)}</span>` : '';
  const tags = groupPill + it.tags.map((t) => `<span class="tag-pill" style="--tag-h:${tagHue(t)}">#${escapeHtml(t)}</span>`).join('');
  const snippet = it.body
    .split('\n')
    .map((l) => l.replace(/^\s*(#{1,6}\s+|>\s?|[-*+]\s+(\[[ xX]\]\s*)?|\d+[.)]\s+|```.*)/, ''))
    .join(' ')
    .replace(/\*\*|~~|`/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);

  if (it.type === 'task') {
    const due = it.due ? dueLabel(it.due, it.done) : null;
    const planView = (state.view === 'today' || state.view === 'week') && !state.date;
    let planBadge = '';
    if (planView && isCarriedOver(it)) {
      planBadge = `<span class="plan-badge carried">${it.plan === 'today' ? '持ち越し' : '先週から'}</span>`;
    } else if (!planView && it.plan && inPlan(it, it.plan)) {
      planBadge = `<span class="plan-badge ${it.plan}">${it.plan === 'today' ? '今日' : '今週'}</span>`;
    }
    return `<li class="item task${it.done ? ' done' : ''}${selected}" data-id="${it.id}">
      <input type="checkbox" class="done-check" data-toggle="${it.id}" ${it.done ? 'checked' : ''} aria-label="完了">
      <div class="item-main">
        <div class="item-title">${escapeHtml(it.title) || '<span class="untitled">(無題のタスク)</span>'}</div>
        <div class="item-meta">
          ${planBadge}
          ${due ? `<span class="due ${due.cls}">${due.text}</span>` : ''}
          ${tags}
        </div>
      </div>
    </li>`;
  }

  return `<li class="item note${selected}" data-id="${it.id}">
    <svg class="note-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 3h9l4 4v14H6z"/><path d="M9 12h7M9 16h5"/></svg>
    <div class="item-main">
      <div class="item-title">${escapeHtml(it.title) || '<span class="untitled">(無題のメモ)</span>'}</div>
      ${snippet ? `<div class="item-snippet">${escapeHtml(snippet)}</div>` : ''}
      <div class="item-meta"><span class="time">${relativeTime(it.updatedAt)}</span>${tags}</div>
    </div>
  </li>`;
}

let editorItemId = null;

function renderEditor() {
  const it = current();
  document.body.classList.toggle('show-editor', !!it);
  $('#editor').hidden = !it;
  $('#editor-empty').hidden = !!it;
  if (!it) { editorItemId = null; return; }

  if (editorItemId !== it.id) {
    editorItemId = it.id;
    fillEditor(it);
  }
  $('#ed-preview').hidden = !state.preview;
  $('#ed-body').hidden = state.preview;
  $('#toggle-preview').textContent = state.preview ? '編集' : 'プレビュー';
  if (state.preview) renderPreview(it);
}

function fillEditor(it) {
  const isTask = it.type === 'task';
  $('#type-badge').textContent = isTask ? 'タスク' : 'メモ';
  $('#type-badge').className = `type-badge ${it.type}`;
  $('#ed-done').hidden = !isTask;
  $('#ed-done').checked = it.done;
  $('#due-field').hidden = !isTask;
  $('#ed-due').value = it.due || '';
  renderRemaining(it);
  $('#plan-field').hidden = !isTask;
  renderPlanButtons(it);
  $('#ed-title').value = it.title;
  $('#ed-title').placeholder = isTask ? 'やること' : 'タイトル';
  $('#ed-tags').value = it.tags.join(' ');
  $('#ed-group').value = it.group;
  $('#group-options').innerHTML = allGroups().map(([g]) => `<option value="${escapeHtml(g)}"></option>`).join('');
  $('#ed-body').value = it.body;
  $('#ed-body').placeholder = isTask
    ? 'メモ (任意)'
    : '本文 (Markdownが使えます: # 見出し、- 箇条書き、- [ ] チェック、**太字**)';
  $('.editor').classList.toggle('is-done', isTask && it.done);
  updateTimestamps(it);
  setSaveState('');
  autoGrow();
}

function renderRemaining(it) {
  const el = $('#due-remaining');
  const show = it.type === 'task' && it.due && !it.done;
  el.hidden = !show;
  if (!show) return;
  const r = remainingText(it.due);
  el.textContent = r.text;
  el.className = `due-remaining ${r.cls}`;
}

function renderPlanButtons(it) {
  // 完了済みで、もう今日/今週リストに出ないものは「なし」扱いで表示
  const active = it.plan && (!it.done || inPlan(it, it.plan)) ? it.plan : '';
  for (const b of $$('#plan-field [data-plan]')) b.classList.toggle('active', b.dataset.plan === active);
}

function renderPreview(it) {
  $('#ed-preview').innerHTML = it.body.trim()
    ? renderMarkdown(it.body)
    : '<p class="muted">本文はまだありません。「編集」から書き始めましょう。</p>';
}

function updateTimestamps(it) {
  $('#timestamps').textContent = `作成 ${formatDateTime(it.createdAt)} ・ 更新 ${formatDateTime(it.updatedAt)}`;
}

function autoGrow() {
  // iPhoneでは本文欄を内容に合わせて伸ばす(画面全体でスクロール)
  const ta = $('#ed-body');
  if (!matchMedia('(max-width: 760px)').matches) { ta.style.height = ''; return; }
  ta.style.height = 'auto';
  ta.style.height = `${Math.max(ta.scrollHeight, 240)}px`;
}

/* ---------- 画面遷移 ---------- */

const isMobile = () => matchMedia('(max-width: 760px)').matches;

function select(id, { focusTitle = false } = {}) {
  const prev = state.selectedId;
  if (prev && prev !== id) discardIfEmpty(prev);
  state.selectedId = id;
  if (id && !history.state?.editor) history.pushState({ editor: true }, '');
  render();
  if (focusTitle) $('#ed-title').focus();
}

function closeEditor() {
  if (!state.selectedId) return;
  discardIfEmpty(state.selectedId);
  state.selectedId = null;
  render();
}

function discardIfEmpty(id) {
  const it = findItem(id);
  if (it && !it.deleted && isEmpty(it)) {
    if (sync.signedIn()) {
      // 他の端末へ送信済みかもしれないので、削除として伝える
      touch(it, { deleted: true });
      return;
    }
    state.items = state.items.filter((x) => x.id !== id);
    pending.delete(id);
    db.hardDelete(id);
  }
}

function setView(view) {
  state.view = view;
  state.tag = null;
  state.date = null;
  savePrefs();
  const it = current();
  if (it && view !== 'all' && (view === 'note') !== (it.type === 'note')) closeEditor();
  render();
  $('#list').scrollTop = 0;
}

function newItem(type) {
  const fields = state.tag ? { tags: [state.tag] } : {};
  if (state.group) fields.group = state.group;
  if (type === 'task' && state.date) fields.due = state.date;
  if (type === 'task' && (state.view === 'today' || state.view === 'week') && !state.date) {
    fields.plan = state.view;
    fields.planAt = ymd(new Date());
  }
  if (type === 'note' && state.view !== 'all' && state.view !== 'note') setView('note');
  if (type === 'task' && state.view === 'note') setView('task');
  if (type === 'task' && state.taskFilter === 'done') state.taskFilter = 'open';
  state.query = '';
  $('#search').value = '';
  const it = createItem(type, fields);
  state.preview = false;
  select(it.id, { focusTitle: true });
}

/* ---------- トースト ---------- */

let toastTimer;
function toast(text, actionLabel, action) {
  const el = $('#toast');
  $('#toast-text').textContent = text;
  const btn = $('#toast-action');
  btn.hidden = !actionLabel;
  btn.textContent = actionLabel || '';
  btn.onclick = () => { el.hidden = true; action?.(); };
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 5000);
}

/* ---------- イベント ---------- */

function bindEvents() {
  for (const btn of $$('.nav-btn[data-view]')) {
    btn.addEventListener('click', () => setView(btn.dataset.view));
  }
  $('#new-note').addEventListener('click', () => newItem('note'));
  $('#new-task').addEventListener('click', () => newItem('task'));

  $('#search').addEventListener('input', (e) => { state.query = e.target.value; renderList(); });

  // カレンダー
  $('#cal-side').addEventListener('click', onCalendarClick);
  $('#cal-mobile').addEventListener('click', onCalendarClick);
  $('#date-chip').addEventListener('click', () => { state.date = null; render(); });

  // 分類
  $('#side-groups').addEventListener('click', onGroupClick);
  $('#group-chips').addEventListener('click', onGroupClick);
  $('#group-chip').addEventListener('click', () => { state.group = null; render(); });
  $('#toggle-group').addEventListener('click', () => {
    state.groupBy = !state.groupBy;
    savePrefs();
    renderGroups();
    renderList();
  });
  $('#toggle-cal').addEventListener('click', () => {
    state.showCal = !state.showCal;
    savePrefs();
    renderFilters();
    renderCalendar();
  });

  $('#task-filter').addEventListener('click', (e) => {
    const chip = e.target.closest('[data-filter]');
    if (!chip) return;
    state.taskFilter = chip.dataset.filter;
    savePrefs();
    renderFilters();
    renderList();
  });

  $('#tag-chips').addEventListener('click', (e) => {
    const chip = e.target.closest('[data-tag]');
    if (!chip) return;
    state.tag = state.tag === chip.dataset.tag ? null : chip.dataset.tag;
    render();
  });

  $('#quick-add').addEventListener('submit', (e) => {
    e.preventDefault();
    const input = $('#quick-add-input');
    const text = input.value.trim();
    if (!text) return;
    // 「#タグ」と「@分類」を取り出す
    const tags = [...text.matchAll(/(?:^|\s)#(\S+)/g)].map((m) => m[1]);
    const groupMatch = text.match(/(?:^|\s)[@＠](\S+)/);
    const group = groupMatch ? groupMatch[1] : (state.group || '');
    const title = text.replace(/(?:^|\s)[#@＠]\S+/g, '').trim() || text;
    if (state.tag) tags.push(state.tag);
    if (state.taskFilter === 'done') state.taskFilter = 'open';
    const plan = !state.date && (state.view === 'today' || state.view === 'week') ? state.view : null;
    createItem('task', { title, tags, group, due: state.date, plan, planAt: plan ? ymd(new Date()) : null });
    input.value = '';
    render();
  });

  $('#list').addEventListener('click', (e) => {
    const toggle = e.target.closest('[data-toggle]');
    if (toggle) {
      e.stopPropagation();
      const it = findItem(toggle.dataset.toggle);
      setDone(it, toggle.checked);
      if (it.done) toggle.classList.add('pop');
      if (it.id === state.selectedId) fillEditor(it);
      renderNav();
      // 完了直後に消えると驚くので少し待ってから並べ替え
      setTimeout(renderList, it.done ? 350 : 0);
      if (it.done) toast('完了にしました', '元に戻す', () => { setDone(it, false); render(); if (it.id === state.selectedId) fillEditor(it); });
      return;
    }
    const head = e.target.closest('[data-group-head]');
    if (head) {
      const k = head.dataset.groupHead;
      state.collapsed = state.collapsed.includes(k) ? state.collapsed.filter((x) => x !== k) : [...state.collapsed, k];
      savePrefs();
      renderList();
      return;
    }
    const li = e.target.closest('.item');
    if (li) select(li.dataset.id);
  });

  // エディタ
  $('#ed-title').addEventListener('input', (e) => { touch(current(), { title: e.target.value }); afterEdit(); });
  $('#ed-body').addEventListener('input', (e) => { touch(current(), { body: e.target.value }); autoGrow(); afterEdit(); });
  $('#ed-tags').addEventListener('change', (e) => {
    const tags = parseTags(e.target.value);
    e.target.value = tags.join(' ');
    touch(current(), { tags });
    render();
  });
  $('#ed-tags').addEventListener('keydown', (e) => { if (e.key === 'Enter') e.target.blur(); });
  $('#ed-group').addEventListener('change', (e) => {
    const group = e.target.value.trim().slice(0, 60);
    e.target.value = group;
    touch(current(), { group });
    render();
  });
  $('#ed-group').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) e.target.blur(); });
  $('#ed-due').addEventListener('change', (e) => { touch(current(), { due: e.target.value || null }); renderRemaining(current()); afterEdit(); });
  $('#clear-due').addEventListener('click', () => { $('#ed-due').value = ''; touch(current(), { due: null }); renderRemaining(current()); afterEdit(); });
  $('#ed-done').addEventListener('change', (e) => {
    const it = current();
    setDone(it, e.target.checked);
    e.target.classList.remove('pop');
    if (it.done) { void e.target.offsetWidth; e.target.classList.add('pop'); }
    $('.editor').classList.toggle('is-done', it.done);
    renderRemaining(it);
    afterEdit();
    renderNav();
  });
  $('#plan-field').addEventListener('click', (e) => {
    const b = e.target.closest('[data-plan]');
    const it = current();
    if (!b || !it) return;
    const plan = b.dataset.plan || null;
    setPlan(it, plan);
    // 完了済みを今日/今週に入れ直した時は未完了に戻す
    if (plan && it.done) setDone(it, false);
    fillEditor(it);
    renderNav();
    renderList();
  });
  $('#ed-title').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); $('#ed-body').focus(); }
  });

  $('#ed-preview').addEventListener('change', (e) => {
    const box = e.target.closest('input[data-line]');
    if (!box) return;
    const it = current();
    touch(it, { body: toggleCheckboxLine(it.body, Number(box.dataset.line)) });
    $('#ed-body').value = it.body;
    renderPreview(it);
    afterEdit();
  });

  $('#toggle-preview').addEventListener('click', togglePreview);
  $('#back').addEventListener('click', () => {
    if (history.state?.editor) history.back(); else closeEditor();
  });
  window.addEventListener('popstate', () => closeEditor());

  $('#delete').addEventListener('click', () => {
    const it = current();
    if (!it) return;
    touch(it, { deleted: true });
    flushSaves();
    state.selectedId = null;
    render();
    if (history.state?.editor) history.back();
    toast(`「${it.title || '無題'}」を削除しました`, '元に戻す', () => {
      touch(it, { deleted: false });
      flushSaves();
      render();
    });
  });

  // 設定
  $('#open-settings').addEventListener('click', openSettings);
  $('#theme-picker').addEventListener('click', (e) => {
    const b = e.target.closest('[data-theme-choice]');
    if (!b) return;
    applyTheme(b.dataset.themeChoice);
    savePrefs();
  });
  $('#export').addEventListener('click', exportBackup);
  $('#import').addEventListener('change', importBackup);

  // ショートカット
  document.addEventListener('keydown', (e) => {
    const typing = /^(INPUT|TEXTAREA)$/.test(document.activeElement?.tagName);
    if (e.altKey && e.code === 'KeyN') { e.preventDefault(); newItem('note'); }
    else if (e.altKey && e.code === 'KeyT') { e.preventDefault(); newItem('task'); }
    else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'e' && current()) { e.preventDefault(); togglePreview(); }
    else if (e.key === '/' && !typing) { e.preventDefault(); $('#search').focus(); }
    else if (e.key === 'Escape' && !$('#settings').open) {
      if (typing) document.activeElement.blur();
      else if (current()) $('#back').click();
    }
  });

  // 閉じる直前・アプリ切替時に保存を確実に
  document.addEventListener('visibilitychange', () => { if (document.hidden) flushSaves(); });
  window.addEventListener('pagehide', flushSaves);
  window.addEventListener('resize', () => { autoGrow(); renderCalendar(); });
  // 一覧の相対時刻を更新
  setInterval(() => { if (!document.hidden) renderList(); }, 60e3);
}

let listRenderTimer;
function afterEdit() {
  const it = current();
  if (it) updateTimestamps(it);
  clearTimeout(listRenderTimer);
  listRenderTimer = setTimeout(renderList, 150);
}

function togglePreview() {
  state.preview = !state.preview;
  savePrefs();
  renderEditor();
  if (!state.preview) $('#ed-body').focus();
}

/* ---------- 同期 ---------- */

/** 他の端末から届いた変更を画面に反映 */
function applyRemote(changed) {
  let editorChanged = false;
  for (const raw of changed) {
    const remote = db.normalize(raw);
    const mine = findItem(remote.id);
    if (!mine) state.items.push(remote);
    else if (remote.updatedAt > mine.updatedAt) {
      Object.assign(mine, remote);
      if (mine.id === state.selectedId) editorChanged = true;
    }
  }
  // 入力中でなければ、開いている編集画面も最新にする
  const typing = document.activeElement?.closest?.('#editor');
  if (editorChanged && !typing) editorItemId = null;
  if (state.selectedId && findItem(state.selectedId)?.deleted) state.selectedId = null;
  render();
}

function renderSync(s = sync.getStatus()) {
  if (!sync.configured) return;
  const inn = sync.signedIn();
  $('#sync-in').hidden = !inn;
  $('#sync-out').hidden = inn;
  if (!inn) {
    if (s.message) showSyncMsg(s.message, true);
    return;
  }
  $('#sync-email-label').textContent = s.email;
  $('#sync-dot').dataset.state = s.state;
  const last = s.lastSyncAt ? new Date(s.lastSyncAt) : null;
  const lastText = last ? `最後の同期: ${last.getMonth() + 1}/${last.getDate()} ${pad(last.getHours())}:${pad(last.getMinutes())}` : 'まだ同期していません';
  const text = {
    syncing: '同期しています…',
    idle: `同期済み ・ ${lastText}`,
    offline: `オフラインです。つながったら自動で同期します ・ ${lastText}`,
    error: `同期できませんでした: ${s.message} ・ ${lastText}`,
  }[s.state] || lastText;
  $('#sync-status').textContent = text;
}

function showSyncMsg(text, isError = false) {
  const el = $('#sync-msg');
  el.hidden = !text;
  el.textContent = text;
  el.classList.toggle('error', isError);
}

function bindSync() {
  if (!sync.configured) return;
  $('#sync-section').hidden = false;
  sync.setHooks({ beforeSync: flushSaves, onRemote: applyRemote, onStatus: renderSync });

  const login = async (create) => {
    const email = $('#sync-email').value.trim();
    const password = $('#sync-password').value;
    if (!/^\S+@\S+\.\S+$/.test(email)) { showSyncMsg('メールアドレスを入れてください', true); return; }
    if (password.length < 6) { showSyncMsg('パスワードは6文字以上にしてください', true); return; }
    $$('#sync-login, #sync-signup').forEach((b) => { b.disabled = true; });
    showSyncMsg(create ? '登録しています…' : 'ログインしています…');
    try {
      const res = await sync.signIn(email, password, { create });
      if (res?.needsConfirm) {
        showSyncMsg(`${email} に確認メールを送りました。メールの中のリンクを開いてから、ここで「ログイン」を押してください(届くまで数分かかることがあります。迷惑メールフォルダも見てください)`);
        return;
      }
      $('#sync-password').value = '';
      showSyncMsg('');
      toast(create ? '登録しました。これからは自動で同期します' : 'ログインしました。これからは自動で同期します');
    } catch (err) {
      showSyncMsg(sync.signedIn() ? `ログインしましたが同期に失敗しました: ${err.message}` : err.message, true);
    } finally {
      $$('#sync-login, #sync-signup').forEach((b) => { b.disabled = false; });
      renderSync();
    }
  };
  $('#sync-login').addEventListener('click', () => login(false));
  $('#sync-signup').addEventListener('click', () => login(true));
  // 設定画面の中で Enter を押しても画面が閉じないように
  for (const id of ['#sync-email', '#sync-password']) {
    $(id).addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); login(false); } });
  }
  $('#sync-now').addEventListener('click', () => { sync.syncNow().catch(() => {}); });
  $('#sync-signout').addEventListener('click', async () => {
    if (!confirm('この端末の同期をやめますか？(この端末のデータは消えません)')) return;
    await sync.signOut();
    renderSync();
  });

  // 開いた時・戻ってきた時・ネットにつながった時・30秒ごとに同期
  document.addEventListener('visibilitychange', () => { if (!document.hidden) sync.schedule(0); });
  window.addEventListener('online', () => sync.schedule(0));
  setInterval(() => { if (!document.hidden) sync.schedule(0); }, 30e3);
  renderSync();
  sync.schedule(0);
}

/** 確認メールのリンクから開かれた時のお知らせ(URLに付いた情報は消す) */
function noticeFromEmailLink() {
  const h = new URLSearchParams(location.hash.slice(1));
  if (!h.has('access_token') && !h.has('error')) return;
  history.replaceState(null, '', location.pathname + location.search);
  if (h.has('error')) toast('確認リンクの期限が切れているか、使用済みです。アプリの設定から「ログイン」を試してください');
  else toast('メールアドレスの確認ができました。PC・iPhoneそれぞれのアプリで、設定 →「ログイン」を押してください');
}

/* ---------- バックアップ ---------- */

async function openSettings() {
  renderSync();
  showSyncMsg('');
  const info = $('#storage-info');
  const items = alive();
  info.textContent = `メモ ${items.filter((i) => i.type === 'note').length}件・タスク ${items.filter((i) => i.type === 'task').length}件`;
  if (navigator.storage?.persisted) {
    const persisted = await navigator.storage.persisted();
    info.textContent += persisted ? ' ・ 永続保存: 有効' : ' ・ 永続保存: 未許可(ブラウザが容量不足時に消す可能性があります)';
  }
  $('#settings').showModal();
}

async function exportBackup() {
  await flushSaves();
  const data = { app: 'memotask', version: 1, exportedAt: new Date().toISOString(), items: await db.getAll() };
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `memotask-${ymd(new Date())}.json`;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function importBackup(e) {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  try {
    const data = JSON.parse(await file.text());
    const items = Array.isArray(data) ? data : data.items;
    if (!Array.isArray(items)) throw new Error('形式が違います');
    await flushSaves();
    const winners = await db.merge(items);
    sync.markDirty(winners);
    state.items = (await db.getAll()).map(db.normalize);
    $('#settings').close();
    render();
    toast(`${winners.length}件を取り込みました(同じものは新しい方を残しました)`);
  } catch (err) {
    console.error(err);
    toast(`読み込めませんでした: ${err.message}`);
  }
}

/* ---------- 起動 ---------- */

function loadPrefs() {
  try {
    const p = JSON.parse(localStorage.getItem(PREFS_KEY) || '{}');
    if (VIEW_TITLES[p.view]) state.view = p.view;
    if (['open', 'done', 'all'].includes(p.taskFilter)) state.taskFilter = p.taskFilter;
    state.preview = !!p.preview;
    state.showCal = !!p.showCal;
    state.theme = p.theme;
    if (typeof p.groupBy === 'boolean') state.groupBy = p.groupBy;
    if (Array.isArray(p.collapsed)) state.collapsed = p.collapsed.map(String);
  } catch { /* 無視 */ }
  applyTheme(state.theme);
}

function savePrefs() {
  localStorage.setItem(PREFS_KEY, JSON.stringify({
    view: state.view, taskFilter: state.taskFilter, preview: state.preview, showCal: state.showCal, theme: state.theme,
    groupBy: state.groupBy, collapsed: state.collapsed,
  }));
}

async function init() {
  loadPrefs();
  // 古いバージョンで作ったデータにも新しい項目(plan など)を補う
  state.items = (await db.getAll()).map(db.normalize);
  // 前回、空のまま残ったものを掃除
  for (const it of state.items.filter((x) => !x.deleted && isEmpty(x))) discardIfEmpty(it.id);
  if (history.state?.editor) history.replaceState(null, '');
  bindEvents();
  render();
  bindSync();
  noticeFromEmailLink();

  navigator.storage?.persist?.();
  if ('serviceWorker' in navigator && window.isSecureContext) {
    navigator.serviceWorker.register('./sw.js').catch((err) => console.warn('SW登録失敗', err));
  }
}

init();
