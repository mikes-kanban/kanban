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
