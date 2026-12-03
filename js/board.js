// Board state shape and mutations.
// Mutations change the board in place and stamp `updatedAt` on every item they touch.
// Deletes are tombstones (deleted: true) so a later merge can't resurrect them.

const DEFAULT_COLUMNS = ['To Do', 'In Progress', 'Done'];

export const PRIORITIES = [
  { value: '', label: 'None' },
  { value: 'low', label: 'Low' },
  { value: 'medium', label: 'Medium' },
  { value: 'high', label: 'High' },
  { value: 'critical', label: 'Critical' },
];
const PRIORITY_VALUES = PRIORITIES.map((p) => p.value);

const PRIORITY_RANK = { '': 0, low: 1, medium: 2, high: 3, critical: 4 };

const LIMITS = { title: 200, notes: 10000, project: 60, task: 500, comment: 5000 };

function now() {
  return new Date().toISOString();
}

function touch(item) {
  item.updatedAt = now();
}

function byOrder(a, b) {
  // Tie-break on id so ordering is deterministic across devices.
  return a.order - b.order || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

function clamp(n, min, max) {
  return Math.max(min, Math.min(max, n));
}

// Give items consecutive `order` values, touching only the ones that change.
function renumber(items) {
  items.forEach((item, index) => {
    if (item.order !== index) {
      item.order = index;
      touch(item);
    }
  });
}

export function createBoard() {
  const board = { schema: 1, columns: [], cards: [] };
  DEFAULT_COLUMNS.forEach((name) => addColumn(board, name));
  return board;
}

// Fill in any card fields missing from older data (e.g. a board saved before a field existed).
export function normalizeBoard(board) {
  board.columns.forEach((column) => {
    column.limit = cleanLimit(column.limit);
    delete column.autoStart; // from a short-lived version with a per-column setting
  });
  board.cards.forEach((card) => {
    if (typeof card.notes !== 'string') card.notes = '';
    if (!PRIORITY_VALUES.includes(card.priority)) card.priority = '';
    if (typeof card.project !== 'string') card.project = '';
    if (!isDateString(card.startDate)) card.startDate = '';
    if (!isDateString(card.dueDate)) card.dueDate = '';
    if (!isDateString(card.completedDate)) card.completedDate = '';
    if (typeof card.startedAt !== 'string') card.startedAt = '';
    if (typeof card.completedAt !== 'string') card.completedAt = '';
    if (!Array.isArray(card.checklist)) card.checklist = [];
    // Tasks saved before they had their own timestamps take the card's.
    card.checklist.forEach((item) => {
      if (typeof item.updatedAt !== 'string') item.updatedAt = card.updatedAt || now();
      if (typeof item.deleted !== 'boolean') item.deleted = false;
    });
    if (!Array.isArray(card.comments)) card.comments = [];
    if (typeof card.archived !== 'boolean') card.archived = false;
    if (typeof card.archivedAt !== 'string') card.archivedAt = '';
    if (typeof card.createdAt !== 'string') card.createdAt = card.updatedAt || now();
  });
  return board;
}

// ---- Queries ----

export function visibleColumns(board) {
  return board.columns.filter((c) => !c.deleted).sort(byOrder);
}

// Cards shown on the board: not deleted, not archived.
export function visibleCards(board, columnId) {
  return board.cards.filter((c) => !c.deleted && !c.archived && c.columnId === columnId).sort(byOrder);
}

// Archived cards, most recently archived first.
export function archivedCards(board) {
  return board.cards
    .filter((c) => !c.deleted && c.archived)
    .sort((a, b) => (b.archivedAt || '').localeCompare(a.archivedAt || ''));
}

export function priorityRank(priority) {
  return PRIORITY_RANK[priority] ?? 0;
}

export function priorityLabel(priority) {
  return PRIORITIES.find((p) => p.value === priority)?.label ?? 'None';
}

// Tasks shown on a card (deleted ones are kept as tombstones for the merge).
export function liveTasks(card) {
  return card.checklist.filter((i) => !i.deleted);
}

// When anything on the card last changed: the card itself, a task, or a new comment.
// (Ticking a task or adding a comment doesn't stamp the card, so other devices' edits
// to the card aren't overwritten.)
export function lastChanged(card) {
  return [card.updatedAt, ...card.checklist.map((i) => i.updatedAt), ...card.comments.map((c) => c.createdAt)]
    .filter(Boolean)
    .reduce((latest, t) => (t > latest ? t : latest), '');
}

export function liveComments(card) {
  return card.comments.filter((c) => !c.deleted);
}

// The leftmost column holds work not started yet (To Do). A card leaving it gets a start date.
export function isBacklogColumn(board, columnId) {
  const columns = visibleColumns(board);
  return columns.length > 1 && columns[0].id === columnId;
}

// The rightmost column counts as "done": no overdue warnings, and cards get a completed date.
export function isDoneColumn(board, columnId) {
  const columns = visibleColumns(board);
  return columns.length > 1 && columns[columns.length - 1].id === columnId;
}

export function findColumn(board, id) {
  return board.columns.find((c) => c.id === id && !c.deleted) || null;
}

export function findCard(board, id) {
  return board.cards.find((c) => c.id === id && !c.deleted) || null;
}

export function cardIndex(board, id) {
  const card = findCard(board, id);
  if (!card) return -1;
  return visibleCards(board, card.columnId).findIndex((c) => c.id === id);
}

export function projectNames(board) {
  const names = new Set();
  board.cards.forEach((c) => {
    if (!c.deleted && c.project) names.add(c.project);
  });
  return [...names].sort((a, b) => a.localeCompare(b));
}

// ---- Dates ("YYYY-MM-DD" strings, as produced by <input type="date">) ----

export function isDateString(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
}

// Day number since epoch, computed in UTC so time zones and DST can't shift it.
function dayNumber(dateString) {
  const [y, m, d] = dateString.split('-').map(Number);
  return Math.round(Date.UTC(y, m - 1, d) / 86400000);
}

export function todayString() {
  return localDateString(new Date());
}

// "YYYY-MM-DD" for a Date, in this device's time zone.
function localDateString(d) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

// How long a finished card took: start to completed, inclusive (same day = 1 day).
// Null unless both dates are set and in order.
export function tookDays(card) {
  const days = durationDays(card.startDate, card.completedDate);
  return days !== null && days >= 1 ? days : null;
}

// Inclusive length in days (start and due on the same day = 1 day).
// Returns null if either date is missing, or < 1 if due is before start.
export function durationDays(startDate, dueDate) {
  if (!isDateString(startDate) || !isDateString(dueDate)) return null;
  return dayNumber(dueDate) - dayNumber(startDate) + 1;
}

// 'overdue', 'soon' (due within 2 days), or ''.
// Days from today until the date (negative = in the past).
export function daysUntil(dateString) {
  return dayNumber(dateString) - dayNumber(todayString());
}

export function dueState(dueDate) {
  if (!isDateString(dueDate)) return '';
  const daysLeft = daysUntil(dueDate);
  if (daysLeft < 0) return 'overdue';
  if (daysLeft <= 2) return 'soon';
  return '';
}

export function formatDate(dateString) {
  if (!isDateString(dateString)) return '';
  const [y, m, d] = dateString.split('-').map(Number);
  const date = new Date(y, m - 1, d);
  const options = { month: 'short', day: 'numeric' };
  if (y !== new Date().getFullYear()) options.year = 'numeric';
  return date.toLocaleDateString(undefined, options);
}

// A day with its year, plus the time when we know it: "Nov 30, 2026, 1:52 PM" or "Nov 30, 2026".
// `iso` is the exact time the app set the date (startedAt / completedAt), or ''.
export function formatDayAndTime(dateString, iso) {
  if (!isDateString(dateString)) return '';
  const exact = iso ? new Date(iso) : null;
  if (exact && !Number.isNaN(exact.getTime()) && localDateString(exact) === dateString) return formatDateTime(iso);
  const [y, m, d] = dateString.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString(undefined, { dateStyle: 'medium' });
}

export function formatDateTime(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

// ---- Work-in-progress limit ----

export const MAX_LIMIT = 99;

// 0 means "no limit".
function cleanLimit(value) {
  const n = Math.floor(Number(value));
  return Number.isFinite(n) && n > 0 ? Math.min(n, MAX_LIMIT) : 0;
}

// True when the column holds more cards than its limit allows.
export function overLimit(board, column) {
  return column.limit > 0 && visibleCards(board, column.id).length > column.limit;
}

// ---- Card field cleaning ----

// The edit form's task list, cleaned. Items are { id, text, done } (no timestamps yet).
function cleanChecklist(list) {
  if (!Array.isArray(list)) return [];
  return list
    .map((item) => ({
      id: typeof item.id === 'string' && item.id ? item.id : crypto.randomUUID(),
      text: String(item.text ?? '').trim().slice(0, LIMITS.task),
      done: Boolean(item.done),
    }))
    .filter((item) => item.text);
}

// Applies the edit form's task list to a card's stored list, task by task:
// - new or changed tasks get a fresh updatedAt; unchanged ones keep theirs;
// - tasks removed in the form become tombstones, so a merge can't bring them back.
// Each task carries its own timestamp, so the merge can combine tasks one by one.
function applyChecklist(stored, draft) {
  const time = now();
  const previous = new Map(stored.map((item) => [item.id, item]));
  const kept = new Set(draft.map((item) => item.id));
  const live = draft.map((item) => {
    const old = previous.get(item.id);
    const unchanged = old && !old.deleted && old.text === item.text && old.done === item.done;
    return unchanged ? old : { ...item, updatedAt: time, deleted: false };
  });
  const removed = stored
    .filter((item) => !kept.has(item.id))
    .map((item) => (item.deleted ? item : { ...item, deleted: true, updatedAt: time }));
  return [...live, ...removed];
}

// Keep only known card fields, with sane values.
function cleanCardFields(fields) {
  const out = {};
  if ('title' in fields) out.title = String(fields.title).trim().slice(0, LIMITS.title);
  if ('notes' in fields) out.notes = String(fields.notes).slice(0, LIMITS.notes);
  if ('priority' in fields) out.priority = PRIORITY_VALUES.includes(fields.priority) ? fields.priority : '';
  if ('project' in fields) out.project = String(fields.project).trim().slice(0, LIMITS.project);
  if ('startDate' in fields) out.startDate = isDateString(fields.startDate) ? fields.startDate : '';
  if ('dueDate' in fields) out.dueDate = isDateString(fields.dueDate) ? fields.dueDate : '';
  if ('completedDate' in fields) out.completedDate = isDateString(fields.completedDate) ? fields.completedDate : '';
  if ('checklist' in fields) out.checklist = cleanChecklist(fields.checklist);
  return out;
}

// ---- Columns ----

export function addColumn(board, name) {
  const column = {
    id: crypto.randomUUID(),
    name: name.trim(),
    order: visibleColumns(board).length,
    limit: 0,
    updatedAt: now(),
    deleted: false,
  };
  board.columns.push(column);
  return column;
}

export function renameColumn(board, id, name) {
  const column = findColumn(board, id);
  const trimmed = name.trim();
  if (!column || !trimmed || column.name === trimmed) return;
  column.name = trimmed;
  touch(column);
}

export function setColumnLimit(board, id, limit) {
  const column = findColumn(board, id);
  const clean = cleanLimit(limit);
  if (!column || column.limit === clean) return;
  column.limit = clean;
  touch(column);
}

export function moveColumn(board, id, toIndex) {
  const column = findColumn(board, id);
  if (!column) return;
  const others = visibleColumns(board).filter((c) => c.id !== id);
  others.splice(clamp(toIndex, 0, others.length), 0, column);
  renumber(others);
}

// Deleting a column also tombstones the cards in it.
export function deleteColumn(board, id) {
  const column = findColumn(board, id);
  if (!column) return;
  visibleCards(board, id).forEach((card) => {
    card.deleted = true;
    touch(card);
  });
  column.deleted = true;
  touch(column);
  renumber(visibleColumns(board));
}

// ---- Cards ----

export function addCard(board, columnId, fields) {
  if (!findColumn(board, columnId)) return null;
  const clean = cleanCardFields(fields);
  if (!clean.title) return null;
  const card = {
    id: crypto.randomUUID(),
    columnId,
    title: clean.title,
    notes: clean.notes ?? '',
    priority: clean.priority ?? '',
    project: clean.project ?? '',
    startDate: clean.startDate ?? '',
    dueDate: clean.dueDate ?? '',
    completedDate: clean.completedDate ?? '',
    startedAt: '', // exact time, only when the app set startDate itself
    completedAt: '', // same, for completedDate
    checklist: applyChecklist([], clean.checklist ?? []),
    comments: [],
    archived: false,
    archivedAt: '',
    order: visibleCards(board, columnId).length,
    createdAt: now(),
    updatedAt: now(),
    deleted: false,
  };
  board.cards.push(card);
  applyArrival(board, card);
  return card;
}

// Dates filled in automatically when a card lands in a column (new, or moved there):
// - any column except the leftmost (To Do) means work has started: an EMPTY start date
//   becomes today, unless the due date has already passed (start would then be after due);
// - the done (rightmost) column sets the completed date to today if it's empty;
// - leaving the done column clears the completed date (the card was reopened).
// Changes the card in place; the caller stamps updatedAt.
function applyArrival(board, card, fromColumnId = null) {
  const today = todayString();
  const time = now();
  const started = visibleColumns(board).length > 1 && !isBacklogColumn(board, card.columnId);
  if (started && !card.startDate && !(card.dueDate && card.dueDate < today)) {
    card.startDate = today;
    card.startedAt = time;
  }
  if (isDoneColumn(board, card.columnId)) {
    if (!card.completedDate) {
      card.completedDate = today;
      card.completedAt = time;
    }
  } else if (fromColumnId && isDoneColumn(board, fromColumnId)) {
    card.completedDate = '';
    card.completedAt = '';
  }
}

// Name for a duplicated card: "Name (copy)", kept within the title length limit.
export function copyTitle(title) {
  const suffix = ' (copy)';
  return `${String(title).slice(0, LIMITS.title - suffix.length)}${suffix}`;
}

export function updateCard(board, id, fields) {
  const card = findCard(board, id);
  if (!card) return;
  const clean = cleanCardFields(fields);
  if ('title' in clean && !clean.title) delete clean.title; // never blank a title

  // Tasks carry their own timestamps: changing them doesn't stamp the card itself.
  if ('checklist' in clean) {
    card.checklist = applyChecklist(card.checklist, clean.checklist);
    delete clean.checklist;
  }

  let changed = false;
  for (const [key, value] of Object.entries(clean)) {
    if (JSON.stringify(card[key]) !== JSON.stringify(value)) {
      card[key] = value;
      changed = true;
      // A date picked by hand has no time of day, so drop the app's exact time for it.
      if (key === 'startDate') card.startedAt = '';
      if (key === 'completedDate') card.completedAt = '';
    }
  }
  if (changed) touch(card);
}

export function deleteCard(board, id) {
  const card = findCard(board, id);
  if (!card) return;
  card.deleted = true;
  touch(card);
  renumber(visibleCards(board, card.columnId));
}

// Move a card to `toIndex` within `toColumnId` (index counted without the card itself).
export function moveCard(board, id, toColumnId, toIndex) {
  const card = findCard(board, id);
  if (!card || !findColumn(board, toColumnId)) return;
  const fromColumnId = card.columnId;

  const target = visibleCards(board, toColumnId).filter((c) => c.id !== id);
  target.splice(clamp(toIndex, 0, target.length), 0, card);

  if (fromColumnId !== toColumnId) {
    card.columnId = toColumnId;
    applyArrival(board, card, fromColumnId);
    touch(card);
    renumber(visibleCards(board, fromColumnId));
  }
  renumber(target);
}

// ---- Archive ----

export function archiveCard(board, id) {
  const card = findCard(board, id);
  if (!card || card.archived) return;
  card.archived = true;
  card.archivedAt = now();
  touch(card);
  renumber(visibleCards(board, card.columnId));
}

export function archiveColumnCards(board, columnId) {
  visibleCards(board, columnId).forEach((card) => archiveCard(board, card.id));
}

export const AUTO_ARCHIVE_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

// Archive done cards nobody has touched for a week. A card qualifies when it's in the
// done (rightmost) column, its completed date is at least 7 days ago, and nothing on it
// (card, task, comment) changed in the last 7 days. The second rule means a card you
// restore, edit or comment on stays for another week. Cards without a completed date
// are left alone. Returns how many cards were archived.
export function autoArchive(board, nowMs = Date.now()) {
  const today = dayNumber(localDateString(new Date(nowMs)));
  const due = board.cards.filter((card) => !card.deleted
    && !card.archived
    && isDoneColumn(board, card.columnId)
    && isDateString(card.completedDate)
    && today - dayNumber(card.completedDate) >= AUTO_ARCHIVE_DAYS
    && nowMs - (Date.parse(lastChanged(card)) || nowMs) >= AUTO_ARCHIVE_DAYS * DAY_MS);
  due.forEach((card) => archiveCard(board, card.id));
  return due.length;
}

// Restored cards go to the bottom of their column (or the first column if theirs was deleted).
export function restoreCard(board, id) {
  const card = findCard(board, id);
  if (!card || !card.archived) return;
  const columns = visibleColumns(board);
  if (!columns.length) return;
  if (!findColumn(board, card.columnId)) card.columnId = columns[0].id;
  card.order = visibleCards(board, card.columnId).length;
  card.archived = false;
  card.archivedAt = '';
  touch(card);
}

// ---- Checklist and comments (changed directly from the card view) ----

export function setChecklistItemDone(board, cardId, itemId, done) {
  const card = findCard(board, cardId);
  const item = card?.checklist.find((i) => i.id === itemId && !i.deleted);
  if (!item || item.done === done) return;
  item.done = done;
  touch(item); // only the task: an edit to the card on another device still survives
}

export function addComment(board, cardId, text) {
  const card = findCard(board, cardId);
  const clean = String(text).trim().slice(0, LIMITS.comment);
  if (!card || !clean) return null;
  const comment = { id: crypto.randomUUID(), text: clean, createdAt: now(), deleted: false };
  card.comments.push(comment);
  // The card itself isn't stamped: comments merge one by one, so a comment added here
  // never overwrites an edit made to the card on another device.
  return comment;
}

// Comments are tombstoned too, so the merge can't bring them back.
export function deleteComment(board, cardId, commentId) {
  const card = findCard(board, cardId);
  const comment = card?.comments.find((c) => c.id === commentId);
  if (!comment || comment.deleted) return;
  comment.deleted = true; // the merge keeps a comment deleted if either side deleted it
}

// ---- Tombstone purge ----

const TOMBSTONE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

// Remove deleted columns and cards whose deletion is over 30 days old, so the file
// doesn't grow forever. (A device offline for longer than that could bring one back.)
export function purgeTombstones(board, nowMs = Date.now()) {
  const expired = (item) => item.deleted && nowMs - (Date.parse(item.updatedAt) || nowMs) > TOMBSTONE_TTL_MS;
  board.columns = board.columns.filter((c) => !expired(c));
  board.cards = board.cards.filter((c) => !expired(c));
  board.cards.forEach((card) => {
    if (card.checklist.some(expired)) card.checklist = card.checklist.filter((i) => !expired(i));
  });
  return board;
}

// ---- Restore from backup ----

// Checks that a decrypted backup looks like a board. Returns it normalized, or null.
export function validBackupBoard(value) {
  if (!value || typeof value !== 'object') return null;
  if (!Array.isArray(value.columns) || !Array.isArray(value.cards)) return null;
  const hasIds = (list) => list.every((item) => item && typeof item.id === 'string');
  if (!hasIds(value.columns) || !hasIds(value.cards)) return null;
  return normalizeBoard(structuredClone(value));
}

// Short description of a backup for the confirmation step.
export function backupSummary(board) {
  const live = board.cards.filter((c) => !c.deleted);
  const times = [...board.columns.map((c) => c.updatedAt), ...board.cards.map(lastChanged)].filter(Boolean).sort();
  return {
    columns: board.columns.filter((c) => !c.deleted).length,
    cards: live.filter((c) => !c.archived).length,
    archived: live.filter((c) => c.archived).length,
    lastChanged: times.at(-1) || '',
  };
}

// Builds the board that replaces `current` with `backup`, in a way that sticks on every
// device. Devices merge instead of overwriting (newer updatedAt wins), so:
// - every item in the backup gets a fresh updatedAt, so it beats other devices' copies;
// - every item missing from the backup becomes a fresh tombstone, so no device merges it back;
// - comments missing from the backup are marked deleted, for the same reason;
// - tasks get the same treatment as cards (fresh timestamps, fresh tombstones).
// Pure: returns a new board, never modifies its inputs.
export function restoreFromBackup(current, backup, nowIso = now()) {
  const restored = structuredClone(backup);
  const currentCards = new Map(current.cards.map((c) => [c.id, c]));
  const backupColumnIds = new Set(restored.columns.map((c) => c.id));
  const backupCardIds = new Set(restored.cards.map((c) => c.id));
  const tombstone = (item) => ({ ...structuredClone(item), deleted: true, updatedAt: nowIso });

  const columns = [
    ...restored.columns.map((c) => ({ ...c, updatedAt: nowIso })),
    ...current.columns.filter((c) => !backupColumnIds.has(c.id)).map(tombstone),
  ];
  const cards = [
    ...restored.cards.map((card) => {
      const currentCard = currentCards.get(card.id);
      const kept = new Set(card.comments.map((c) => c.id));
      const dropped = (currentCard?.comments || [])
        .filter((c) => !kept.has(c.id))
        .map((c) => ({ ...structuredClone(c), deleted: true }));
      const keptTasks = new Set(card.checklist.map((i) => i.id));
      const droppedTasks = (currentCard?.checklist || []).filter((i) => !keptTasks.has(i.id));
      const checklist = [
        ...card.checklist.map((i) => ({ ...i, updatedAt: nowIso })),
        ...droppedTasks.map(tombstone),
      ];
      return { ...card, checklist, comments: [...card.comments, ...dropped], updatedAt: nowIso };
    }),
    ...current.cards.filter((c) => !backupCardIds.has(c.id)).map(tombstone),
  ];
  return { schema: Math.max(current.schema || 1, restored.schema || 1), columns, cards };
}
