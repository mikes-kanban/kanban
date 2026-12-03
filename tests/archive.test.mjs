// Auto-archive (js/board.js): done cards untouched for 7 days are archived.
// Uses a fake clock so "a week later" can be tested. Fake data only.
import { test, mock, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import * as B from '../js/board.js';
import { mergeBoards } from '../js/merge.js';

const DAY = 24 * 60 * 60 * 1000;
const START = Date.parse('2026-11-02T15:00:00'); // local time, mid-afternoon

beforeEach(() => mock.timers.enable({ apis: ['Date'], now: START }));
afterEach(() => mock.timers.reset());

const later = (days) => mock.timers.setTime(Date.now() + days * DAY);

// A board with one card moved to Done "now", so it gets today's completed date.
function doneCard() {
  const b = B.createBoard();
  const [todo, , done] = B.visibleColumns(b);
  const c = B.addCard(b, todo.id, { title: 'Card' });
  B.moveCard(b, c.id, done.id, 0);
  return { b, c, todo, done };
}

test('a done card untouched for 7 days is archived, once', () => {
  const { b, c } = doneCard();
  later(7);
  assert.equal(B.autoArchive(b), 1);
  assert.equal(c.archived, true);
  assert.equal(c.archivedAt, new Date().toISOString());
  assert.equal(c.updatedAt, new Date().toISOString(), 'stamped, so it syncs');
  assert.equal(B.autoArchive(b), 0, 'nothing left to archive');
});

test('not before 7 days', () => {
  const { b, c } = doneCard();
  later(6.9);
  assert.equal(B.autoArchive(b), 0);
  assert.equal(c.archived, false);
});

test('only the done column: old cards elsewhere stay', () => {
  const b = B.createBoard();
  const [todo, doing] = B.visibleColumns(b);
  const a = B.addCard(b, todo.id, { title: 'A' });
  const d = B.addCard(b, doing.id, { title: 'D' });
  later(30);
  assert.equal(B.autoArchive(b), 0);
  assert.equal(a.archived || d.archived, false);
});

test('a done card with its completed date cleared by hand is never archived', () => {
  const { b, c } = doneCard();
  B.updateCard(b, c.id, { completedDate: '' });
  later(60);
  assert.equal(B.autoArchive(b), 0);
});

test('a completed date set by hand to long ago still waits 7 days after the last change', () => {
  const { b, c } = doneCard();
  later(2);
  B.updateCard(b, c.id, { completedDate: '2026-01-01' });
  later(6);
  assert.equal(B.autoArchive(b), 0);
  later(1);
  assert.equal(B.autoArchive(b), 1);
});

test('editing the card restarts the 7 days', () => {
  const { b, c } = doneCard();
  later(5);
  B.updateCard(b, c.id, { notes: 'more' });
  later(5);
  assert.equal(B.autoArchive(b), 0, '10 days in Done, but edited 5 days ago');
  later(2);
  assert.equal(B.autoArchive(b), 1);
});

test('ticking a task or adding a comment also restarts the 7 days', () => {
  const { b, c } = doneCard();
  B.updateCard(b, c.id, { checklist: [{ text: 'task' }] });
  later(6);
  B.setChecklistItemDone(b, c.id, c.checklist[0].id, true);
  later(6);
  assert.equal(B.autoArchive(b), 0, 'task ticked 6 days ago');
  B.addComment(b, c.id, 'note');
  later(6);
  assert.equal(B.autoArchive(b), 0, 'comment added 6 days ago');
  later(1);
  assert.equal(B.autoArchive(b), 1);
});

test('a restored card stays for another 7 days', () => {
  const { b, c } = doneCard();
  later(8);
  B.autoArchive(b);
  B.restoreCard(b, c.id);
  assert.equal(B.autoArchive(b), 0, 'not re-archived straight away');
  later(6);
  assert.equal(B.autoArchive(b), 0);
  later(1);
  assert.equal(B.autoArchive(b), 1);
});

test('moving a card out of Done and back gives it a fresh completed date', () => {
  const { b, c, todo, done } = doneCard();
  later(10);
  B.moveCard(b, c.id, todo.id, 0);
  B.moveCard(b, c.id, done.id, 0);
  assert.equal(c.completedDate, B.todayString());
  later(6);
  assert.equal(B.autoArchive(b), 0);
});

test('deleted and already-archived cards are skipped', () => {
  const { b, c } = doneCard();
  const { c: other } = (() => {
    const [todo, , done] = B.visibleColumns(b);
    const o = B.addCard(b, todo.id, { title: 'Other' });
    B.moveCard(b, o.id, done.id, 0);
    return { c: o };
  })();
  B.deleteCard(b, c.id);
  B.archiveCard(b, other.id);
  const archivedAt = other.archivedAt;
  later(30);
  assert.equal(B.autoArchive(b), 0);
  assert.equal(other.archivedAt, archivedAt, 'manual archive time kept');
});

test('it archives several cards at once and keeps the rest of Done in order', () => {
  const { b, done } = doneCard();
  const [todo] = B.visibleColumns(b);
  later(3);
  const fresh = B.addCard(b, todo.id, { title: 'Fresh' });
  B.moveCard(b, fresh.id, done.id, 5);
  const old2 = B.addCard(b, done.id, { title: 'Old 2' }); // created in Done: completed today
  old2.completedDate = '2026-11-02'; // pretend it was completed with the first card
  old2.updatedAt = new Date(START).toISOString();
  later(4.5);
  assert.equal(B.autoArchive(b), 2);
  assert.deepEqual(B.visibleCards(b, done.id).map((c) => c.title), ['Fresh']);
  assert.equal(fresh.order, 0);
});

test('two devices auto-archiving the same card agree after merging', () => {
  const { b } = doneCard();
  const phone = structuredClone(b);
  later(8);
  B.autoArchive(b);
  later(0.01);
  B.autoArchive(phone);
  const m1 = mergeBoards(b, phone);
  const m2 = mergeBoards(phone, b);
  assert.deepEqual(m1, m2);
  assert.equal(m1.cards[0].archived, true);
});

test('a comment added on another device survives the auto-archive', () => {
  const { b, c } = doneCard();
  const phone = structuredClone(b);
  later(8);
  B.addComment(phone, c.id, 'late thought'); // phone, offline
  B.autoArchive(b); // laptop
  const merged = mergeBoards(b, phone);
  assert.equal(merged.cards[0].archived, true);
  assert.equal(B.liveComments(merged.cards[0]).length, 1);
});

// ---- Ways a card can sit in Done without a completed date ----

test('cards already in Done before automatic dates existed have no completed date', () => {
  const b = B.createBoard();
  const done = B.visibleColumns(b)[2];
  const old = B.addCard(b, done.id, { title: 'Old' });
  delete old.completedDate; delete old.completedAt; // as saved by the previous version
  B.normalizeBoard(b);
  assert.equal(old.completedDate, '');
  later(30);
  assert.equal(B.autoArchive(b), 0);
});

test('rearranging columns: cards already in the new rightmost column get no date', () => {
  const b = B.createBoard();
  const [, doing, done] = B.visibleColumns(b);
  const c = B.addCard(b, doing.id, { title: 'In progress' });
  B.moveColumn(b, done.id, 1); // Done no longer rightmost; In Progress is
  assert.equal(B.isDoneColumn(b, doing.id), true);
  assert.equal(c.completedDate, '');
  B.deleteColumn(b, doing.id);
  const d = B.addCard(b, B.visibleColumns(b)[1].id, { title: 'In Done' });
  assert.equal(d.completedDate, B.todayString());
  B.addColumn(b, 'Released'); // a new column on the right becomes "done"
  assert.equal(B.isDoneColumn(b, d.columnId), false);
  later(30);
  assert.equal(B.autoArchive(b), 0, 'Done is no longer rightmost; Released is empty');
});
