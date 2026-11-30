// Board mutations (js/board.js): timestamps, tombstones, limits.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as B from '../js/board.js';
import { tick } from './helpers.mjs';

function boardWithCard(fields = {}) {
  const b = B.createBoard();
  const c = B.addCard(b, b.columns[0].id, { title: 'Card', ...fields });
  return { b, c };
}

test('a fresh board has To Do, In Progress, Done, with no limits', () => {
  const b = B.createBoard();
  assert.deepEqual(B.visibleColumns(b).map((c) => c.name), ['To Do', 'In Progress', 'Done']);
  assert.ok(b.columns.every((c) => c.limit === 0));
});

test('new tasks get their own updatedAt', () => {
  const { c } = boardWithCard({ checklist: [{ text: 'one' }, { text: 'two' }] });
  assert.equal(c.checklist.length, 2);
  assert.ok(c.checklist.every((i) => i.updatedAt && i.deleted === false));
});

test('ticking a task stamps the task, not the card', async () => {
  const { b, c } = boardWithCard({ checklist: [{ text: 'one' }] });
  const cardTime = c.updatedAt;
  await tick();
  B.setChecklistItemDone(b, c.id, c.checklist[0].id, true);
  assert.equal(c.checklist[0].done, true);
  assert.equal(c.updatedAt, cardTime);
  assert.ok(c.checklist[0].updatedAt > cardTime);
  assert.equal(B.lastChanged(c), c.checklist[0].updatedAt);
});

test('edit form: removed tasks become tombstones, unchanged ones keep their time', async () => {
  const { b, c } = boardWithCard({ checklist: [{ text: 'keep' }, { text: 'remove' }, { text: 'change' }] });
  const [keep, remove, change] = c.checklist.map((i) => ({ ...i }));
  await tick();
  B.updateCard(b, c.id, {
    checklist: [{ id: keep.id, text: 'keep', done: false }, { id: change.id, text: 'changed', done: false }, { text: 'new' }],
  });
  const byId = (id) => c.checklist.find((i) => i.id === id);
  assert.equal(byId(keep.id).updatedAt, keep.updatedAt, 'unchanged task keeps its time');
  assert.ok(byId(change.id).updatedAt > change.updatedAt, 'changed task gets a new time');
  assert.equal(byId(remove.id).deleted, true, 'removed task is a tombstone');
  assert.deepEqual(B.liveTasks(c).map((i) => i.text), ['keep', 'changed', 'new']);
});

test('changing only tasks in the edit form does not stamp the card', async () => {
  const { b, c } = boardWithCard({ checklist: [{ text: 'one' }] });
  const cardTime = c.updatedAt;
  await tick();
  B.updateCard(b, c.id, { title: 'Card', checklist: [...B.liveTasks(c), { text: 'two' }] });
  assert.equal(c.updatedAt, cardTime);
  assert.equal(B.liveTasks(c).length, 2);
});

test('a deleted task cannot be ticked', () => {
  const { b, c } = boardWithCard({ checklist: [{ text: 'one' }] });
  const id = c.checklist[0].id;
  B.updateCard(b, c.id, { checklist: [] });
  B.setChecklistItemDone(b, c.id, id, true);
  assert.equal(c.checklist[0].done, false);
});

test('normalizeBoard upgrades old tasks and columns', () => {
  const old = {
    schema: 1,
    columns: [{ id: 'c1', name: 'To Do', order: 0, updatedAt: '2026-01-01T00:00:00.000Z', deleted: false }],
    cards: [{ id: 'a', columnId: 'c1', title: 'A', order: 0, updatedAt: '2026-01-02T00:00:00.000Z', deleted: false,
      checklist: [{ id: 't', text: 'old task', done: true }] }],
  };
  const b = B.normalizeBoard(old);
  assert.equal(b.columns[0].limit, 0);
  assert.equal(b.cards[0].checklist[0].updatedAt, '2026-01-02T00:00:00.000Z');
  assert.equal(b.cards[0].checklist[0].deleted, false);
});

test('purge removes task tombstones older than 30 days', () => {
  const { b, c } = boardWithCard({ checklist: [{ text: 'old' }, { text: 'live' }] });
  c.checklist[0].deleted = true;
  c.checklist[0].updatedAt = '2020-01-01T00:00:00.000Z';
  B.purgeTombstones(b);
  assert.deepEqual(c.checklist.map((i) => i.text), ['live']);
});

test('column limit: set, clamp, clear, over-limit check', () => {
  const b = B.createBoard();
  const col = b.columns[1];
  B.setColumnLimit(b, col.id, '2');
  assert.equal(col.limit, 2);
  ['a', 'b'].forEach((t) => B.addCard(b, col.id, { title: t }));
  assert.equal(B.overLimit(b, col), false, 'at the limit is fine');
  B.addCard(b, col.id, { title: 'c' });
  assert.equal(B.overLimit(b, col), true, 'over the limit');
  B.setColumnLimit(b, col.id, '');
  assert.equal(col.limit, 0);
  assert.equal(B.overLimit(b, col), false);
  for (const bad of ['-3', 'abc', '0', 0, null]) {
    B.setColumnLimit(b, col.id, bad);
    assert.equal(col.limit, 0, `rejects ${bad}`);
  }
  B.setColumnLimit(b, col.id, '1000');
  assert.equal(col.limit, B.MAX_LIMIT);
  B.setColumnLimit(b, col.id, '2.7');
  assert.equal(col.limit, 2);
});

test('setting the same limit again does not stamp the column', async () => {
  const b = B.createBoard();
  const col = b.columns[1];
  B.setColumnLimit(b, col.id, 3);
  const time = col.updatedAt;
  await tick();
  B.setColumnLimit(b, col.id, '3');
  assert.equal(col.updatedAt, time);
});

test('adding or deleting a comment does not stamp the card', async () => {
  const { b, c } = boardWithCard();
  const cardTime = c.updatedAt;
  await tick();
  const comment = B.addComment(b, c.id, 'hello');
  assert.equal(c.updatedAt, cardTime);
  assert.equal(B.lastChanged(c), comment.createdAt, '"Updated" still shows the new comment');
  await tick();
  B.deleteComment(b, c.id, comment.id);
  assert.equal(c.updatedAt, cardTime);
  assert.equal(B.liveComments(c).length, 0);
});

test('a duplicate is named "… (copy)" and stays within the length limit', () => {
  assert.equal(B.copyTitle('Plan trip'), 'Plan trip (copy)');
  const long = 'x'.repeat(200);
  assert.equal(B.copyTitle(long).length, 200);
  assert.ok(B.copyTitle(long).endsWith(' (copy)'));
});

// ---- Automatic start and completed dates ----

// Board with To Do, In Progress, Done. Dates are relative to today.
function datedBoard() {
  const b = B.createBoard();
  const [todo, doing, done] = B.visibleColumns(b);
  return { b, todo, doing, done, today: B.todayString() };
}
const dayOffset = (n) => {
  const d = new Date();
  d.setDate(d.getDate() + n);
  const pad = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

test('leaving To Do fills an empty start date with today', () => {
  const { b, todo, doing, today } = datedBoard();
  const c = B.addCard(b, todo.id, { title: 'A' });
  assert.equal(c.startDate, '');
  B.moveCard(b, c.id, doing.id, 0);
  assert.equal(c.startDate, today);
});

test('any column after To Do counts, including going straight to Done', () => {
  const { b, todo, done, today } = datedBoard();
  const extra = B.addColumn(b, 'Blocked');
  B.moveColumn(b, extra.id, 2); // between In Progress and Done
  const c = B.addCard(b, todo.id, { title: 'A' });
  B.moveCard(b, c.id, extra.id, 0);
  assert.equal(c.startDate, today);
  const d = B.addCard(b, todo.id, { title: 'B' });
  B.moveCard(b, d.id, done.id, 0);
  assert.equal(d.startDate, today);
  assert.equal(B.tookDays(d), 1);
});

test('an existing start date is never overwritten', () => {
  const { b, todo, doing } = datedBoard();
  const c = B.addCard(b, todo.id, { title: 'A', startDate: '2026-01-05' });
  B.moveCard(b, c.id, doing.id, 0);
  assert.equal(c.startDate, '2026-01-05');
});

test('no start date when the due date has already passed', () => {
  const { b, todo, doing } = datedBoard();
  const c = B.addCard(b, todo.id, { title: 'A', dueDate: dayOffset(-1) });
  B.moveCard(b, c.id, doing.id, 0);
  assert.equal(c.startDate, '');
  const d = B.addCard(b, todo.id, { title: 'B', dueDate: B.todayString() });
  B.moveCard(b, d.id, doing.id, 0);
  assert.equal(d.startDate, B.todayString(), 'due today is fine');
});

test('moving back to To Do keeps the start date; staying in To Do sets nothing', () => {
  const { b, todo, doing, today } = datedBoard();
  const c = B.addCard(b, todo.id, { title: 'A' });
  B.moveCard(b, c.id, doing.id, 0);
  B.moveCard(b, c.id, todo.id, 0);
  assert.equal(c.startDate, today);
  const plain = B.addCard(b, todo.id, { title: 'B' });
  B.moveCard(b, plain.id, todo.id, 0);
  assert.equal(plain.startDate, '');
});

test('a card created in To Do has no start date; created in In Progress, it does', () => {
  const { b, todo, doing, today } = datedBoard();
  assert.equal(B.addCard(b, todo.id, { title: 'A' }).startDate, '');
  assert.equal(B.addCard(b, doing.id, { title: 'B' }).startDate, today);
});

test('reaching the done column sets completed; leaving it clears completed', () => {
  const { b, todo, doing, done, today } = datedBoard();
  const c = B.addCard(b, todo.id, { title: 'A' });
  B.moveCard(b, c.id, doing.id, 0);
  B.moveCard(b, c.id, done.id, 0);
  assert.equal(c.completedDate, today);
  B.moveCard(b, c.id, doing.id, 0);
  assert.equal(c.completedDate, '', 'reopened');
  assert.equal(c.startDate, today, 'start date kept');
});

test('a completed date set by hand is kept when the card reaches done', () => {
  const { b, todo, done } = datedBoard();
  const c = B.addCard(b, todo.id, { title: 'A' });
  B.updateCard(b, c.id, { completedDate: '2026-11-20' });
  B.moveCard(b, c.id, done.id, 0);
  assert.equal(c.completedDate, '2026-11-20');
});

test('a card created in done is completed today; with one column nothing counts as done', () => {
  const { b, done, today } = datedBoard();
  assert.equal(B.addCard(b, done.id, { title: 'A' }).completedDate, today);
  const single = { schema: 1, columns: [], cards: [] };
  const only = B.addColumn(single, 'Only');
  const lone = B.addCard(single, only.id, { title: 'B' });
  assert.equal(lone.completedDate, '');
  assert.equal(lone.startDate, '');
});

test('"took" counts start to completed, inclusive', () => {
  assert.equal(B.tookDays({ startDate: '2026-11-01', completedDate: '2026-11-01' }), 1);
  assert.equal(B.tookDays({ startDate: '2026-11-01', completedDate: '2026-11-10' }), 10);
  assert.equal(B.tookDays({ startDate: '2026-11-10', completedDate: '2026-11-01' }), null);
  assert.equal(B.tookDays({ startDate: '', completedDate: '2026-11-01' }), null);
});

test('older boards get the new fields', () => {
  const b = B.normalizeBoard({
    schema: 1,
    columns: [{ id: 'c1', name: 'X', order: 0, autoStart: true, updatedAt: '2026-01-01T00:00:00.000Z', deleted: false }],
    cards: [{ id: 'a', columnId: 'c1', title: 'A', order: 0, updatedAt: '2026-01-01T00:00:00.000Z', deleted: false }],
  });
  assert.equal('autoStart' in b.columns[0], false);
  assert.equal(b.cards[0].completedDate, '');
});

test('automatic dates record the exact time; changing a date by hand drops it', () => {
  const { b, todo, doing, done } = datedBoard();
  const c = B.addCard(b, todo.id, { title: 'A' });
  B.moveCard(b, c.id, doing.id, 0);
  assert.ok(c.startedAt && c.startedAt.length > 10, 'startedAt set');
  B.moveCard(b, c.id, done.id, 0);
  assert.ok(c.completedAt, 'completedAt set');
  B.updateCard(b, c.id, { title: 'A' }); // unrelated edit keeps them
  assert.ok(c.startedAt && c.completedAt);
  B.updateCard(b, c.id, { startDate: '2026-11-01', completedDate: '2026-11-20' });
  assert.equal(c.startedAt, '');
  assert.equal(c.completedAt, '');
  B.moveCard(b, c.id, doing.id, 0);
  assert.equal(c.completedDate, '');
  assert.equal(c.completedAt, '');
});

test('date display: year always, time when the app set it', () => {
  const at = new Date(2026, 10, 30, 13, 52).toISOString(); // Nov 30, 2026, 1:52 PM local time
  const withTime = B.formatDayAndTime('2026-11-30', at);
  assert.match(withTime, /2026/);
  assert.match(withTime, /52/, `has the time: ${withTime}`);
  assert.equal(withTime, B.formatDateTime(at), 'same format as Created / Updated');
  const dayOnly = B.formatDayAndTime('2026-11-30', '');
  assert.match(dayOnly, /2026/);
  assert.doesNotMatch(dayOnly, /52/);
  assert.equal(B.formatDayAndTime('2026-11-29', at), B.formatDayAndTime('2026-11-29', ''), 'time ignored if it is for another day');
  assert.equal(B.formatDayAndTime('', at), '');
});
