// Conflict merge (js/merge.js): two devices' versions of the board combined item by item.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mergeBoards } from '../js/merge.js';
import { T, col, card, task, comment, board, find, same } from './helpers.mjs';

const base = [col('c1', 0), col('c2', 0, { order: 1 })];

test('a card added on each side: both kept', () => {
  const m = mergeBoards(board(base, [card('a', 'c1', 1)]), board(base, [card('b', 'c1', 2)]));
  assert.ok(find(m, 'a') && find(m, 'b'));
});

test('same card edited on both sides: newer wins, whichever side is local', () => {
  const L = board(base, [card('a', 'c1', 5, { title: 'laptop' })]);
  const R = board(base, [card('a', 'c1', 3, { title: 'phone' })]);
  assert.equal(find(mergeBoards(L, R), 'a').title, 'laptop');
  assert.equal(find(mergeBoards(R, L), 'a').title, 'laptop');
});

test('delete after an edit: stays deleted', () => {
  const L = board(base, [card('a', 'c1', 5, { deleted: true })]);
  const R = board(base, [card('a', 'c1', 3, { title: 'edited earlier' })]);
  assert.equal(find(mergeBoards(L, R), 'a').deleted, true);
});

test('edit after a delete: the edit wins', () => {
  const L = board(base, [card('a', 'c1', 3, { deleted: true })]);
  const R = board(base, [card('a', 'c1', 5, { title: 'edited later' })]);
  assert.equal(find(mergeBoards(L, R), 'a').deleted, false);
});

test('a card only on one side survives', () => {
  assert.ok(find(mergeBoards(board(base, [card('a', 'c1', 1)]), board(base, [])), 'a'));
});

test('move between columns: newer move wins', () => {
  const m = mergeBoards(board(base, [card('a', 'c2', 6)]), board(base, [card('a', 'c1', 4)]));
  assert.equal(find(m, 'a').columnId, 'c2');
});

test('comments from both devices survive; a deleted one stays deleted', () => {
  const L = board(base, [card('a', 'c1', 9, { title: 'laptop', comments: [comment('x', 1), comment('y', 2)] })]);
  const R = board(base, [card('a', 'c1', 4, { title: 'phone', comments: [comment('x', 1, { deleted: true }), comment('z', 3)] })]);
  const a = find(mergeBoards(L, R), 'a');
  assert.equal(a.comments.map((c) => c.id).join(), 'x,y,z');
  assert.equal(a.comments.find((c) => c.id === 'x').deleted, true);
  assert.equal(a.title, 'laptop', 'other fields still follow the newer card');
});

test('exact tie: identical result on both devices', () => {
  const L = board(base, [card('a', 'c1', 5, { title: 'AAA' })]);
  const R = board(base, [card('a', 'c1', 5, { title: 'ZZZ' })]);
  assert.ok(same(mergeBoards(L, R), mergeBoards(R, L)));
});

test('exact tie with a tombstone: the delete wins', () => {
  const L = board(base, [card('a', 'c1', 5)]);
  const R = board(base, [card('a', 'c1', 5, { deleted: true })]);
  assert.ok(find(mergeBoards(L, R), 'a').deleted && find(mergeBoards(R, L), 'a').deleted);
});

test('column deleted on one side, card added to it on the other: card moves to the first column', () => {
  const L = board([col('c1', 0), col('c2', 8, { order: 1, deleted: true })], []);
  const R = board([col('c1', 0), col('c2', 0, { order: 1 })], [card('n', 'c2', 9)]);
  const m = mergeBoards(L, R);
  assert.equal(find(m, 'n').columnId, 'c1');
  assert.equal(find(m, 'n').deleted, false);
  assert.equal(m.columns.find((c) => c.id === 'c2').deleted, true);
});

test('column renamed on both: newer name wins', () => {
  const m = mergeBoards(board([col('c1', 2, { name: 'Todo' })], []), board([col('c1', 7, { name: 'Backlog' })], []));
  assert.equal(m.columns[0].name, 'Backlog');
});

test('column limit follows the newer column', () => {
  const m = mergeBoards(board([col('c1', 2, { limit: 3 })], []), board([col('c1', 7, { limit: 5 })], []));
  assert.equal(m.columns[0].limit, 5);
});

test('pure: inputs never modified, output shares no objects', () => {
  const L = board(base, [card('a', 'c1', 1, { checklist: [task('t', 1)] })]);
  const R = board(base, [card('b', 'c1', 2)]);
  const before = JSON.stringify([L, R]);
  const m = mergeBoards(L, R);
  find(m, 'a').title = 'mutated';
  find(m, 'a').checklist[0].done = true;
  assert.equal(JSON.stringify([L, R]), before);
});

test('commutative and idempotent', () => {
  const L = board(base, [card('a', 'c1', 1), card('b', 'c2', 3)]);
  const R = board(base, [card('c', 'c1', 2), card('a', 'c1', 4)]);
  const m = mergeBoards(L, R);
  assert.ok(same(m, mergeBoards(R, L)), 'merge(L, R) = merge(R, L)');
  assert.ok(same(mergeBoards(m, m), m), 'merging the result with itself changes nothing');
  assert.ok(same(mergeBoards(m, L), m), 're-merging with an input changes nothing');
});

// ---- Tasks, merged one by one ----

test('task ticked on one device, card edited on the other: both survive', () => {
  // Laptop edits the description (card newer); phone ticks a task (task newer, card untouched).
  const laptop = board(base, [card('a', 'c1', 5, { notes: 'new notes', checklist: [task('t1', 1), task('t2', 1)] })]);
  const phone = board(base, [card('a', 'c1', 1, { checklist: [task('t1', 7, { done: true }), task('t2', 1)] })]);
  for (const m of [mergeBoards(laptop, phone), mergeBoards(phone, laptop)]) {
    const a = find(m, 'a');
    assert.equal(a.notes, 'new notes');
    assert.equal(a.checklist.find((i) => i.id === 't1').done, true);
  }
});

test('different tasks ticked on each device: both ticks kept', () => {
  const L = board(base, [card('a', 'c1', 1, { checklist: [task('t1', 4, { done: true }), task('t2', 1)] })]);
  const R = board(base, [card('a', 'c1', 1, { checklist: [task('t1', 1), task('t2', 6, { done: true })] })]);
  const a = find(mergeBoards(L, R), 'a');
  assert.deepEqual(a.checklist.map((i) => i.done), [true, true]);
});

test('same task changed on both: newer wins', () => {
  const L = board(base, [card('a', 'c1', 1, { checklist: [task('t1', 8, { done: false, text: 'later' })] })]);
  const R = board(base, [card('a', 'c1', 1, { checklist: [task('t1', 3, { done: true, text: 'earlier' })] })]);
  const t1 = find(mergeBoards(R, L), 'a').checklist[0];
  assert.equal(t1.text, 'later');
  assert.equal(t1.done, false);
});

test('tasks added on both devices: all kept, same order on both', () => {
  const L = board(base, [card('a', 'c1', 2, { checklist: [task('t1', 1), task('laptop', 3)] })]);
  const R = board(base, [card('a', 'c1', 1, { checklist: [task('t1', 1), task('phone', 4)] })]);
  const m1 = mergeBoards(L, R);
  assert.equal(find(m1, 'a').checklist.map((i) => i.id).join(), 't1,laptop,phone');
  assert.ok(same(m1, mergeBoards(R, L)));
});

test('task deleted after a tick elsewhere: stays deleted; tick after delete: comes back', () => {
  const del = (m) => board(base, [card('a', 'c1', 1, { checklist: [task('t1', m, { deleted: true })] })]);
  const ticked = (m) => board(base, [card('a', 'c1', 1, { checklist: [task('t1', m, { done: true })] })]);
  assert.equal(find(mergeBoards(del(6), ticked(4)), 'a').checklist[0].deleted, true);
  assert.equal(find(mergeBoards(del(4), ticked(6)), 'a').checklist[0].deleted, false);
});

test('tasks: exact ties converge, merge is idempotent', () => {
  const L = board(base, [card('a', 'c1', 5, { checklist: [task('t1', 5, { text: 'AAA' })] })]);
  const R = board(base, [card('a', 'c1', 5, { checklist: [task('t1', 5, { text: 'ZZZ' })] })]);
  const m = mergeBoards(L, R);
  assert.ok(same(m, mergeBoards(R, L)));
  assert.ok(same(mergeBoards(m, m), m));
  assert.ok(same(mergeBoards(m, R), m));
});

// ---- Comments vs. card edits ----

test('comment added on one device, card edited on the other: both survive', () => {
  // Phone adds a comment (card untouched); laptop edits the description (card newer).
  const laptop = board(base, [card('a', 'c1', 5, { notes: 'new notes' })]);
  const phone = board(base, [card('a', 'c1', 1, { comments: [comment('hi', 7)] })]);
  for (const m of [mergeBoards(laptop, phone), mergeBoards(phone, laptop)]) {
    const a = find(m, 'a');
    assert.equal(a.notes, 'new notes');
    assert.equal(a.comments.map((c) => c.id).join(), 'hi');
  }
});

test('comment deleted on one device, card edited on the other: both survive', () => {
  const laptop = board(base, [card('a', 'c1', 5, { notes: 'new notes', comments: [comment('x', 1)] })]);
  const phone = board(base, [card('a', 'c1', 1, { comments: [comment('x', 1, { deleted: true })] })]);
  const a = find(mergeBoards(laptop, phone), 'a');
  assert.equal(a.notes, 'new notes');
  assert.equal(a.comments[0].deleted, true);
});

test('timestamps in helpers are ordered (sanity)', () => {
  assert.ok(T(1) < T(2));
});
