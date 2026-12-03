
(() => {
'use strict';

// ============================================================
// CONSTANTS
// ============================================================
const VALID_VIEWS = ['kanban', 'dashboard', 'mindmap', 'calendar'];

const DEFAULT_COLUMNS = () => ([
  { id: 'col_todo',     title: 'To Do',       color: '#a3a3a3', isDone: false, wipLimit: 0 },
  { id: 'col_progress', title: 'In Progress', color: '#60a5fa', isDone: false, wipLimit: 0 },
  { id: 'col_done',     title: 'Done',        color: '#34d399', isDone: true,  wipLimit: 0 }
]);

const PRIORITY_LABELS = { none: 'Без', low: 'Низкий', medium: 'Средний', high: 'Высокий' };
const PRIORITY_ORDER = { high: 3, medium: 2, low: 1, none: 0 };
const MAX_VIDEO_SIZE = 50 * 1024 * 1024;
const IMG_MAX_DIM = 1600;
const IMG_THUMB_DIM = 320;
const IMG_QUALITY = 0.82;
const ALLOWED_IMAGE_MIME = ['image/jpeg','image/png','image/webp','image/gif','image/heic','image/heif'];
const ALLOWED_VIDEO_MIME = ['video/mp4','video/webm','video/quicktime','video/x-m4v'];
const LEGACY_KEYS = ['kanban_tasks_v2', 'kanban_tasks_v3', 'kanban_data_v4'];
const COLOR_RE = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;
const DONE_TITLE_RE = /(done|выполн|готов|заверш|finish|complete)/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const UNDO_TTL = 5500;

// ============================================================
// STATE
// ============================================================
let state = {
  boards: [],
  activeBoardId: '',
  boardName: '',
  columns: [],
  tasks: [],
  _tasksByBoard: {}
};

let currentView = 'kanban';
let theme = 'light';
let searchQuery = '';
let filterTag = '';
let filterPriority = '';
let sortMode = 'manual';
let filterDeadline = '';
let calendarCursor = new Date();

let drag = null;
let lastPointer = { x: 0, y: 0 };
let autoScrollInterval = null;
let autoScrollDir = { x: 0, y: 0 };
let lastDragEndTime = 0;

let editingTaskId = null;
let editingPriority = 'none';
let tempChecklist = [];
let tempResults = [];
let tempFiles = [], newFiles = [];
const mm = { k: 1, x: 40, y: 40, sel: null, nodes: {}, ptrs: new Map(), down: null, drag: null, pinch: null, lastTap: null, fitBoard: '' };
let modalInitialSnapshot = null;
let lastFocusBeforeModal = null;
let editingBoardName = '';
let editingColumns = [];

const undoStack = [];
let lightboxToken = 0;
const thumbCache = new Map();
const objectURLs = new Set();
const pendingMediaDeletes = new Map();

let broadcast = null;
try { broadcast = new BroadcastChannel('kanban_sync'); } catch (_) {}

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

// ============================================================
// BOARDS: core helpers
// ============================================================
function getBoard(id) { return state.boards.find(b => b.id === id); }
function getActiveBoard() { return getBoard(state.activeBoardId); }

const cardsOnly = () => state.tasks.filter(t => !t.parentId);
const fmtSize = n => n > 1048576 ? (n / 1048576).toFixed(1) + ' МБ' : Math.max(1, Math.round(n / 1024)) + ' КБ';
const kids = (pid, colId) => state.tasks.filter(t => t.parentId === pid && (pid || t.columnId === colId)).sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
// Construct a local parent index from the current task array, without caching.
// Each invocation sees deletes, restores, board switches and committed edits.
function subtree(id) {
  const children = new Map();
  for (const task of state.tasks) {
    const parentId = task.parentId;
    if (!parentId) continue;
    let siblings = children.get(parentId);
    if (!siblings) {
      siblings = [];
      children.set(parentId, siblings);
    }
    siblings.push(task);
  }
  // Reverse pushes preserve the old depth-first order of the original array.
  const stack = [];
  const roots = children.get(id) || [];
  for (let i = roots.length - 1; i >= 0; i--) stack.push(roots[i]);
  const seen = new Set([id]);
  const result = [];
  while (stack.length) {
    const task = stack.pop();
    if (seen.has(task.id)) continue;
    seen.add(task.id);
    result.push(task);
    const descendants = children.get(task.id);
    if (descendants) {
      for (let i = descendants.length - 1; i >= 0; i--) stack.push(descendants[i]);
    }
  }
  return result;
}
function normalizeTree(tasks) {
  const byId = new Map(tasks.map(t => [t.id, t])), fix = [];
  for (const t of tasks) {
    let top = t; const seen = new Set([t.id]);
    while (top.parentId) {
      const p = byId.get(top.parentId);
      if (!p || seen.has(p.id)) { top.parentId = ''; if (!fix.includes(top)) fix.push(top); break; }
      seen.add(p.id); top = p;
    }
    if (top !== t && t.columnId !== top.columnId) { t.columnId = top.columnId; if (!fix.includes(t)) fix.push(t); }
  }
  return fix;
}
function topOrder(colId) {
  const orders = state.tasks.filter(t => t.columnId === colId).map(t => t.order ?? 0);
  return orders.length ? Math.min(...orders) - 1 : 0;
}

async function moveTaskToColumn(task, columnId) {
  const tasks = state.tasks;
  const moved = { ...applyColumnChange(task, columnId), order: topOrder(columnId) };
  const descendants = subtree(task.id)
    .filter(child => child.columnId !== columnId)
    .map(child => applyColumnChange(child, columnId));
  const updates = [moved, ...descendants];
  await dbPutTasks(updates);

  const byId = new Map(updates.map(update => [update.id, update]));
  for (let i = 0; i < tasks.length; i++) {
    const update = byId.get(tasks[i].id);
    if (update) tasks[i] = update;
  }
}

function applyActiveBoard() {
  const b = getActiveBoard();
  if (!b) return;
  state.boardName = b.name;
  state.columns = b.columns;
  state.tasks = state._tasksByBoard[b.id] || (state._tasksByBoard[b.id] = []);
  updateBoardSelect();
}

function updateBoardSelect() {
  const sel = $('#boardSelect');
  if (!sel) return;
  sel.innerHTML = state.boards.map(b =>
    `<option value="${escapeHtml(b.id)}"${b.id === state.activeBoardId ? ' selected' : ''}>${escapeHtml(b.name)}</option>`
  ).join('');
}

async function persistBoards(activeBoardId = state.activeBoardId) {
  await dbPutSettingsBulk([
    ['boards', state.boards],
    ['activeBoardId', activeBoardId]
  ]);
}

let switchingBoard = false;
async function switchBoard(id) {
  const select = $('#boardSelect');
  if (switchingBoard || !getBoard(id) || id === state.activeBoardId) {
    if (select) select.value = state.activeBoardId;
    return false;
  }
  switchingBoard = true;
  try {
    if (savingTask) {
      showToast('Дождитесь сохранения задачи');
      return false;
    }
    const modal = $('#taskModal');
    if (modal.classList.contains('open') && isModalDirty()) {
      const discard = await confirmDialog('Сменить доску без сохранения?', 'Несохранённые изменения задачи будут потеряны.');
      if (!discard) return false;
    }
    // A save may have started while the confirmation dialog was open.
    if (savingTask) {
      showToast('Дождитесь сохранения задачи');
      return false;
    }
    try { await persistBoards(id); }
    catch (e) { showToast('Не сохранилось: ' + e.message); return false; }
    if (modal.classList.contains('open')) closeModal('taskModal');
    state.activeBoardId = id;
    applyActiveBoard();
    renderBoard();
    saveUIState();
    notifyOtherTabs();
    return true;
  } finally {
    switchingBoard = false;
    if (select) select.value = state.activeBoardId;
  }
}

async function addBoard(name) {
  const board = sanitizeBoard({
    id: 'board_' + generateId(),
    name: (name || '').trim() || 'Новая доска',
    columns: DEFAULT_COLUMNS()
  });
  state.boards.push(board);
  state._tasksByBoard[board.id] = [];
  try { await persistBoards(); }
  catch (e) {
    state.boards = state.boards.filter(b => b.id !== board.id);
    delete state._tasksByBoard[board.id];
    showToast('Не удалось создать доску: ' + e.message); return;
  }
  await switchBoard(board.id);
  showToast(`Доска «${board.name}» создана`);
}

let deletingBoard = false;
async function deleteBoard(id) {
  if (deletingBoard) return false;
  if (state.boards.length <= 1) { showToast('Нельзя удалить единственную доску'); return false; }
  const board = getBoard(id);
  if (!board) return false;
  if (savingTask || switchingBoard || importInProgress || $('#taskModal').classList.contains('open')) {
    showToast('Сначала завершите редактирование или импорт'); return false;
  }
  deletingBoard = true;
  try {
    const tasks = state._tasksByBoard[id] || [];
    const msg = tasks.length
      ? 'Удалить доску «' + board.name + '» вместе с ' + tasks.length + ' задачами и их вложениями? Это нельзя отменить.'
      : 'Удалить пустую доску «' + board.name + '»? Это нельзя отменить.';
    if (!await confirmDialog('Удалить доску', msg)) return false;
    // A board change or task editor may have started while the dialog was open.
    if (state.boards.length <= 1 || !getBoard(id) || state.activeBoardId !== id ||
        savingTask || switchingBoard || importInProgress || $('#taskModal').classList.contains('open')) {
      showToast('Состояние доски изменилось. Повторите удаление.'); return false;
    }
    const nextBoards = state.boards.filter(b => b.id !== id);
    const nextActiveId = nextBoards[0].id;
    await dbDeleteBoard(id, nextBoards, nextActiveId, undoMediaIds);
    state.boards = nextBoards;
    delete state._tasksByBoard[id];
    state.activeBoardId = nextActiveId;
    if ($('#settingsModal').classList.contains('open')) closeModal('settingsModal');
    applyActiveBoard();
    renderBoard();
    saveUIState();
    notifyOtherTabs();
    showToast('Доска удалена');
    return true;
  } catch (e) {
    showToast('Ошибка удаления: ' + e.message);
    return false;
  } finally {
    deletingBoard = false;
  }
}

// ============================================================
// UTILITIES
// ============================================================
function generateId() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 9); }
function escapeHtml(s) {
  if (s == null) return '';
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#039;');
}
function truncate(s, max) {
  if (!s || s.length <= max) return s || '';
  const slice = s.slice(0, max);
  const sp = slice.lastIndexOf(' ');
  return (sp > max * 0.6 ? slice.slice(0, sp) : slice).trim() + '…';
}
function createTrackedURL(blob) { const url = URL.createObjectURL(blob); objectURLs.add(url); return url; }
function revokeTrackedURL(url) { if (!url) return; URL.revokeObjectURL(url); objectURLs.delete(url); }
function revokeAllTrackedURLs() { for (const url of objectURLs) URL.revokeObjectURL(url); objectURLs.clear(); }
window.addEventListener('pagehide', revokeAllTrackedURLs);

function isValidISODate(str) {
  if (!str) return true;
  if (!DATE_RE.test(str)) return false;
  const d = parseISO(str);
  return !isNaN(d.getTime()) && toISO(d) === str;
}
function isAllowedMediaType(type) {
  if (!type) return false;
  return ALLOWED_IMAGE_MIME.includes(type) || ALLOWED_VIDEO_MIME.includes(type);
}

// ============================================================
// DATES
// ============================================================
const MONTHS = ['янв','фев','мар','апр','мая','июн','июл','авг','сен','окт','ноя','дек'];
const MONTHS_FULL = ['Январь','Февраль','Март','Апрель','Май','Июнь','Июль','Август','Сентябрь','Октябрь','Ноябрь','Декабрь'];
const DAYS_SHORT = ['Пн','Вт','Ср','Чт','Пт','Сб','Вс'];
function parseISO(s) { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); }
function toISO(d) { return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`; }
function todayISO() { return toISO(new Date()); }
function dayDiff(iso) {
  const now = new Date();
  const t = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  return Math.round((parseISO(iso) - t) / 86400000);
}
function formatDate(iso) {
  const d = parseISO(iso);
  const base = `${d.getDate()} ${MONTHS[d.getMonth()]}`;
  return d.getFullYear() === new Date().getFullYear() ? base : `${base} ${d.getFullYear()}`;
}

function undoMediaIds() {
  return undoStack.flatMap(entry => entry.mediaIds || []);
}

async function mediaCleanupOrphans() {
  try {
    if (document.querySelector('.modal.open') || drag || savingTask || importInProgress) return;
    const keys = await mediaGetAllKeys();
    if (document.querySelector('.modal.open') || drag || savingTask || importInProgress) return;
    await mediaDeleteUnreferenced(keys.filter(key => !pendingMediaDeletes.has(key)), undoMediaIds);
  } catch (e) { console.warn('mediaCleanupOrphans', e); }
}
const dueMediaDeletes = new Set();
let mediaDeleteTimer = null;
function scheduleMediaDelete(mediaId, delay = UNDO_TTL) {
  if (!mediaId) return;
  cancelMediaDelete(mediaId);
  const t = setTimeout(() => {
    pendingMediaDeletes.delete(mediaId);
    thumbCache.delete(mediaId);
    dueMediaDeletes.add(mediaId);
    if (mediaDeleteTimer == null) mediaDeleteTimer = setTimeout(() => {
      mediaDeleteTimer = null;
      const ids = [...dueMediaDeletes];
      dueMediaDeletes.clear();
      void mediaDeleteUnreferenced(ids, undoMediaIds).catch(() => {});
    }, 0);
  }, delay);
  pendingMediaDeletes.set(mediaId, t);
}
function cancelMediaDelete(mediaId) {
  if (!mediaId) return;
  dueMediaDeletes.delete(mediaId);
  const t = pendingMediaDeletes.get(mediaId);
  if (t) { clearTimeout(t); pendingMediaDeletes.delete(mediaId); }
}

// ============================================================
// UNDO STACK
// ============================================================
function pushUndo(op) {
  const entry = { id: generateId(), ...op, expiresAt: Date.now() + UNDO_TTL };
  undoStack.push(entry);
  const now = Date.now();
  for (let i = undoStack.length - 1; i >= 0; i--) {
    if (!undoStack[i].restoring && undoStack[i].expiresAt <= now) {
      const exp = undoStack.splice(i, 1)[0];
      try { exp.onExpire?.(); } catch (_) {}
    }
  }
  return entry.id;
}
async function restoreUndo(id) {
  const entry = undoStack.find(op => op.id === id);
  if (!entry || entry.restoring || importInProgress) return;
  if (entry.expiresAt <= Date.now()) {
    undoStack.splice(undoStack.indexOf(entry), 1);
    entry.onExpire?.();
    return;
  }
  entry.restoring = true;
  try {
    if (await entry.restore()) {
      const index = undoStack.indexOf(entry);
      if (index !== -1) undoStack.splice(index, 1);
    }
  } finally { entry.restoring = false; }
}

// ============================================================
// CROSS-TAB SYNC
// ============================================================
function notifyOtherTabs() {
  if (broadcast) broadcast.postMessage({ type: 'changed', at: Date.now() });
  if (globalThis.KanbanTaskReminders) queueTaskReminders();
}
let syncReloadTimer = null;
function setupBroadcast() {
  if (!broadcast) return;
  broadcast.onmessage = () => {
    clearTimeout(syncReloadTimer);
    if (document.querySelector('.modal.open') || drag) {
      syncReloadTimer = setTimeout(() => broadcast.onmessage && broadcast.onmessage({}), 1500);
      return;
    }
    syncReloadTimer = setTimeout(async () => {
      try { await reloadFromDb(); }
      catch (e) { console.warn('[sync] reload failed', e); }
    }, 200);
  };
}

// ============================================================
// UI STATE
// ============================================================
function saveUIState() {
  try {
    localStorage.setItem('kanban_ui', JSON.stringify({
      sortMode, filterTag, filterDeadline, filterPriority, currentView
    }));
  } catch (_) {}
}
function loadUIState() {
  try {
    const s = JSON.parse(localStorage.getItem('kanban_ui') || '{}');
    const sorts = ['manual','created_desc','created_asc','updated_desc','deadline_asc','priority_desc','title'];
    const deadlines = ['', 'overdue', 'today', 'week', 'none', 'attention'];
    const priorities = ['', 'high', 'medium', 'low', 'none'];
    if (sorts.includes(s.sortMode)) sortMode = s.sortMode;
    if (typeof s.filterTag === 'string') filterTag = s.filterTag;
    if (deadlines.includes(s.filterDeadline)) filterDeadline = s.filterDeadline;
    if (priorities.includes(s.filterPriority)) filterPriority = s.filterPriority;
    if (VALID_VIEWS.includes(s.currentView)) currentView = s.currentView;
  } catch (_) {}
}

// ============================================================
// STORAGE INFO
// ============================================================
async function updateStorageInfo() {
  const el = $('#storageInfo');
  if (!el) return;
  try {
    if (!navigator.storage || !navigator.storage.estimate) { el.textContent = 'Хранилище: ?'; return; }
    const est = await navigator.storage.estimate();
    const usageMB = (est.usage / 1048576).toFixed(1);
    const quotaMB = (est.quota / 1048576).toFixed(0);
    const pct = est.quota ? (est.usage / est.quota * 100) : 0;
    el.textContent = `${usageMB} / ${quotaMB} МБ`;
    el.classList.remove('warn', 'danger');
    if (pct >= 80) el.classList.add('danger');
    else if (pct >= 60) el.classList.add('warn');
    el.title = `Использовано ${usageMB} МБ из ~${quotaMB} МБ (${pct.toFixed(1)}%)`;
  } catch (_) { el.textContent = 'Хранилище: ?'; }
}

// ============================================================
// SANITIZE
// ============================================================
function sanitizeTask(t) {
  if (!t || typeof t !== 'object') return null;
  const attachedResults = new Set((Array.isArray(t.files) ? t.files : []).map(f => f?.resultId).filter(Boolean));
  const results = Array.isArray(t.results) ? t.results.filter(r => r && typeof r.text === 'string' && (r.text.trim() || attachedResults.has(r.id))).map(r => ({
    id: String(r.id || 'result_' + generateId()), text: r.text,
    createdAt: Number.isFinite(r.createdAt) ? r.createdAt : Date.now(),
    updatedAt: Number.isFinite(r.updatedAt) ? r.updatedAt : (Number.isFinite(r.createdAt) ? r.createdAt : Date.now())
  })) : [];
  const resultIds = new Set(results.map(r => r.id));
  return {
    id: String(t.id || generateId()),
    boardId: typeof t.boardId === 'string' ? t.boardId : '',
    columnId: String(t.columnId || t.colId || ''),
    title: String(t.title || t.name || 'Без названия'),
    desc: String(t.desc || t.description || ''),
    tags: Array.isArray(t.tags) ? t.tags.map(String).filter(Boolean) : [],
    priority: PRIORITY_LABELS[t.priority] ? t.priority : 'none',
    deadline: typeof t.deadline === 'string' ? t.deadline : (typeof t.dueDate === 'string' ? t.dueDate : ''),
    ...(/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(t.reminderTime) ? { reminderTime: t.reminderTime } : {}),
    parentId: typeof t.parentId === 'string' ? t.parentId : '',
    files: Array.isArray(t.files)
      ? t.files.filter(f => f && typeof f.id === 'string').map(f => ({ id: f.id, name: String(f.name || 'Файл'), type: String(f.type || ''), size: +f.size || 0, ...(resultIds.has(f.resultId) ? { resultId: f.resultId } : {}), ...(+f.dur ? { dur: +f.dur } : {}), ...(Array.isArray(f.peaks) ? { peaks: f.peaks.slice(0, 96).map(n => Math.max(0, Math.min(100, +n || 0))) } : {}) }))
      : (typeof t.mediaId === 'string' ? [{ id: t.mediaId, name: 'Вложение', type: String(t.mediaType || ''), size: 0 }] : []),
    checklist: Array.isArray(t.checklist)
      ? t.checklist.map(c => c && typeof c === 'object' ? {
          id: String(c.id || 'cl_' + generateId()),
          text: String(c.text || ''),
          checked: !!(c.checked || c.done)
        } : null).filter(c => c && c.text)
      : [],
    results,
    order: typeof t.order === 'number' ? t.order : 0,
    createdAt: typeof t.createdAt === 'number' ? t.createdAt : Date.now(),
    updatedAt: typeof t.updatedAt === 'number' ? t.updatedAt : Date.now(),
    completedAt: typeof t.completedAt === 'number' ? t.completedAt : null
  };
}
function sanitizeColumn(c) {
  const title = String((c && c.title) || 'Колонка');
  return {
    id: String((c && c.id) || 'col_' + generateId()),
    title,
    color: typeof (c && c.color) === 'string' && COLOR_RE.test(c.color) ? c.color : '#a3a3a3',
    isDone: typeof (c && c.isDone) === 'boolean' ? c.isDone : DONE_TITLE_RE.test(title),
    wipLimit: (typeof (c && c.wipLimit) === 'number' && c.wipLimit > 0) ? Math.floor(c.wipLimit) : 0
  };
}
function sanitizeBoard(b) {
  return {
    id: String((b && b.id) || 'board_' + generateId()),
    name: String((b && b.name) || 'Доска'),
    columns: Array.isArray(b && b.columns) && b.columns.length ? b.columns.map(sanitizeColumn) : DEFAULT_COLUMNS()
  };
}

// ============================================================
// COMPLETED-AT
// ============================================================
function computeCompletedAt(oldColId, newColId, existingValue) {
  const oldCol = state.columns.find(c => c.id === oldColId);
  const newCol = state.columns.find(c => c.id === newColId);
  if (newCol && newCol.isDone && (!oldCol || !oldCol.isDone)) return Date.now();
  if (oldCol && oldCol.isDone && (!newCol || !newCol.isDone)) return null;
  return existingValue || null;
}
function applyColumnChange(task, newColumnId) {
  return {
    ...task,
    columnId: newColumnId,
    updatedAt: Date.now(),
    completedAt: computeCompletedAt(task.columnId, newColumnId, task.completedAt)
  };
}

// ============================================================
// LOAD
// ============================================================
function tryLoadLegacyTasks() {
  for (const key of LEGACY_KEYS) {
    try {
      const raw = localStorage.getItem(key);
      if (!raw) continue;
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed;
      if (parsed && Array.isArray(parsed.tasks)) return parsed.tasks;
    } catch (_) {}
  }
  return null;
}
function mapLegacyColumn(oldId, columns) {
  if (!oldId) return columns[0].id;
  if (columns.some(c => c.id === oldId)) return oldId;
  const map = { todo: 0, inprogress: 1, done: 2 };
  const idx = map[oldId];
  if (typeof idx === 'number' && columns[idx]) return columns[idx].id;
  return columns[0].id;
}

function rebucket(allTasks, boards, activeBoardId) {
  state.boards = boards;
  state.activeBoardId = activeBoardId;

  const byId = {};
  boards.forEach(b => { byId[b.id] = []; });
  const fallback = boards[0].id;
  const toFix = [];

  const seen = new Set();
  for (const raw of allTasks) {
    const t = sanitizeTask(raw);
    if (!t) continue;
    if (seen.has(t.id)) continue;
    seen.add(t.id);

    let bid = t.boardId;
    if (!bid || !byId[bid]) {
      bid = fallback;
      t.boardId = bid;
      toFix.push(t);
    }
    byId[bid].push(t);
    if (raw.mediaId && !Array.isArray(raw.files) && !toFix.includes(t)) toFix.push(t);
  }

  boards.forEach(b => toFix.push(...normalizeTree(byId[b.id])));
  state._tasksByBoard = byId;
  return toFix;
}

async function loadData() {
  try {
    const rawTasks = await dbGetAllTasks();
    const settings = await dbGetSettings();

    let boards = [];
    if (Array.isArray(settings.boards) && settings.boards.length) {
      boards = settings.boards.map(sanitizeBoard);
    } else if (settings.boardName || settings.columns) {
      boards = [sanitizeBoard({
        id: 'board_main',
        name: settings.boardName || 'Моя доска',
        columns: Array.isArray(settings.columns) && settings.columns.length
          ? settings.columns : DEFAULT_COLUMNS()
      })];
    } else {
      boards = [sanitizeBoard({ id: 'board_main', name: 'Моя доска' })];
    }

    if (rawTasks.length === 0 && !settings.p19_zip_imported) {
      const legacy = tryLoadLegacyTasks();
      if (legacy && legacy.length) {
        const fallbackBoard = boards[0];
        legacy.forEach((t, i) => {
          if (!t || typeof t !== 'object') return;
          rawTasks.push({
            ...t,
            id: t.id || generateId(),
            boardId: fallbackBoard.id,
            columnId: mapLegacyColumn(t.colId || t.columnId, fallbackBoard.columns),
            order: typeof t.order === 'number' ? t.order : i
          });
        });
      }
    }

    let activeId = settings.activeBoardId;
    if (!activeId || !boards.some(b => b.id === activeId)) activeId = boards[0].id;

    const toFix = rebucket(rawTasks, boards, activeId);
    if (toFix.length) {
      try { await dbPutTasks(toFix); } catch (e) { console.warn('orphans', e); }
    }

    const colFix = [];
    for (const b of state.boards) {
      const validCols = new Set(b.columns.map(c => c.id));
      for (const t of state._tasksByBoard[b.id]) {
        if (!validCols.has(t.columnId)) {
          t.columnId = b.columns[0].id;
          t.updatedAt = Date.now();
          colFix.push(t);
        }
      }
    }
    if (colFix.length) {
      try { await dbPutTasks(colFix); } catch (e) { console.warn(e); }
    }

    if (!Array.isArray(settings.boards) || !settings.boards.length) {
      await dbPutSettingsBulk([
        ['boards', state.boards],
        ['activeBoardId', state.activeBoardId]
      ]);
    }

    applyActiveBoard();
    if (globalThis.KanbanTaskReminders) queueTaskReminders();
  } catch (e) {
    console.error('loadData', e);
    showToast('Не удалось загрузить данные: ' + (e.message || ''));
  }
}

async function reloadFromDb() {
  const rawTasks = await dbGetAllTasks();
  const settings = await dbGetSettings();
  const boards = Array.isArray(settings.boards) && settings.boards.length
    ? settings.boards.map(sanitizeBoard)
    : [sanitizeBoard({ id: 'board_main', name: settings.boardName || 'Моя доска',
        columns: settings.columns || DEFAULT_COLUMNS() })];
  let activeId = settings.activeBoardId;
  if (!activeId || !boards.some(b => b.id === activeId)) activeId = boards[0].id;

  rebucket(rawTasks, boards, activeId);
  applyActiveBoard();
  thumbCache.clear();
  renderBoard();
  if (globalThis.KanbanTaskReminders) queueTaskReminders();
}

// ============================================================
// FILTER / SORT
// ============================================================
function getVisibleTasks() {
  const q = searchQuery.trim().toLowerCase();
  const doneColIds = new Set(state.columns.filter(c => c.isDone).map(c => c.id));
  return state.tasks.filter(t => {
    if (t.parentId) return false;
    if (filterTag && !t.tags.some(tag => tag.toLowerCase() === filterTag.toLowerCase())) return false;
    if (filterPriority) {
      if (filterPriority === 'none') { if (t.priority !== 'none') return false; }
      else if (t.priority !== filterPriority) return false;
    }
    if (filterDeadline) {
      if (filterDeadline === 'none') { if (t.deadline) return false; }
      else {
        if (!t.deadline) return false;
        const diff = dayDiff(t.deadline);
        if (filterDeadline === 'attention') { if (diff > 0 || doneColIds.has(t.columnId)) return false; }
        else if (filterDeadline === 'overdue') { if (diff >= 0 || doneColIds.has(t.columnId)) return false; }
        else if (filterDeadline === 'today') { if (diff !== 0 || doneColIds.has(t.columnId)) return false; }
        else if (filterDeadline === 'week') { if (diff < 0 || diff > 6 || doneColIds.has(t.columnId)) return false; }
      }
    }
    if (q) {
      const checklistText = t.checklist.map(c => c.text).join(' ');
      const hay = (t.title + ' ' + t.desc + ' ' + t.tags.join(' ') + ' ' + checklistText).toLowerCase();
      if (!hay.includes(q) && !(t.results || []).some(r => r.text.toLowerCase().includes(q)) &&
          !(t.files || []).some(f => f.resultId && f.name.toLowerCase().includes(q))) return false;
    }
    return true;
  });
}
function sortTasks(list) {
  const copy = [...list];
  switch (sortMode) {
    case 'created_desc': return copy.sort((a, b) => b.createdAt - a.createdAt);
    case 'created_asc':  return copy.sort((a, b) => a.createdAt - b.createdAt);
    case 'updated_desc': return copy.sort((a, b) => b.updatedAt - a.updatedAt);
    case 'deadline_asc':
      return copy.sort((a, b) => {
        if (!a.deadline && !b.deadline) return 0;
        if (!a.deadline) return 1;
        if (!b.deadline) return -1;
        return a.deadline.localeCompare(b.deadline);
      });
    case 'priority_desc':
      return copy.sort((a, b) => {
        const pa = PRIORITY_ORDER[a.priority] || 0;
        const pb = PRIORITY_ORDER[b.priority] || 0;
        if (pa !== pb) return pb - pa;
        return b.updatedAt - a.updatedAt;
      });
    case 'title': return copy.sort((a, b) => a.title.localeCompare(b.title, 'ru'));
    case 'manual':
    default: return copy.sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  }
}
function getAllTags() {
  const set = new Set();
  state.tasks.forEach(t => t.tags.forEach(tag => set.add(tag)));
  return [...set].sort((a, b) => a.localeCompare(b, 'ru'));
}
function isDragAllowed() {
  return sortMode === 'manual' && !searchQuery.trim() && !filterTag && !filterDeadline && !filterPriority;
}

// ============================================================
// THUMB CACHE
// ============================================================
async function getThumb(mediaId) {
  if (!mediaId) return null;
  if (thumbCache.has(mediaId)) return thumbCache.get(mediaId);
  try {
    const m = await mediaGet(mediaId);
    const thumb = m ? (m.thumb || null) : null;
    if (thumb) thumbCache.set(mediaId, thumb);
    return thumb;
  } catch (_) { return null; }
}

