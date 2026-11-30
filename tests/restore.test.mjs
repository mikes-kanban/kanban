// Restore from backup (Board.restoreFromBackup): the restore must stick on every device,
// even though devices merge (newer updatedAt wins) instead of overwriting.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as B from '../js/board.js';
import { mergeBoards } from '../js/merge.js';
import { tick, same } from './helpers.mjs';

const live = (b) => b.cards.filter((c) => !c.deleted).map((c) => c.title).sort();
const byTitle = (b, t) => b.cards.find((c) => c.title === t && !c.deleted);
const liveTaskTexts = (c) => B.liveTasks(c).map((i) => `${i.text}${i.done ? '✓' : ''}`).join();

// Backup taken with cards A (comment c1, task t1) and B. Afterwards: C added, A renamed,
// B deleted, comment c2 and task t2 added to A, t1 ticked. The phone has all that, plus
// one more edit of its own just before the restore.
async function scenario() {
  const board = B.createBoard();
  const col = board.columns[0].id;
  B.addCard(board, col, { title: 'A', checklist: [{ text: 't1' }] });
  B.addCard(board, col, { title: 'B' });
  B.addComment(board, byTitle(board, 'A').id, 'c1');
  const backup = B.validBackupBoard(structuredClone(board));
  await tick();

  B.addCard(board, col, { title: 'C' });
  const a = byTitle(board, 'A');
  B.updateCard(board, a.id, { title: 'A renamed', checklist: [...B.liveTasks(a), { text: 't2' }] });
  B.setChecklistItemDone(board, a.id, a.checklist[0].id, true);
  B.deleteCard(board, byTitle(board, 'B').id);
  B.addComment(board, a.id, 'c2');
  const phone = structuredClone(board);
  await tick();
  B.updateCard(phone, byTitle(phone, 'C').id, { title: 'C edited on phone' });
  await tick();
  return { board, backup, phone };
}

test('validBackupBoard accepts a board and rejects junk', async () => {
  const { backup } = await scenario();
  assert.deepEqual(live(backup), ['A', 'B']);
  assert.equal(B.validBackupBoard({ columns: 'x', cards: [] }), null);
  assert.equal(B.validBackupBoard(null), null);
});

test('restore is pure and gives exactly the backup', async () => {
  const { board, backup } = await scenario();
  const before = JSON.stringify(board);
  const restored = B.restoreFromBackup(board, backup);
  assert.equal(JSON.stringify(board), before);
  assert.deepEqual(live(restored), ['A', 'B']);
});

test('restore sticks when merged with another device, in either order', async () => {
  const { board, backup, phone } = await scenario();
  const restored = B.restoreFromBackup(board, backup);
  for (const merged of [mergeBoards(phone, restored), mergeBoards(restored, phone)]) {
    assert.deepEqual(live(merged), ['A', 'B'], 'A and B back, C gone, rename undone');
    const a = byTitle(merged, 'A');
    assert.equal(B.liveComments(a).map((c) => c.text).join(), 'c1', 'comment added after the backup stays gone');
    assert.equal(liveTaskTexts(a), 't1', 'task added after the backup stays gone, tick undone');
  }
  assert.ok(same(mergeBoards(phone, restored), mergeBoards(restored, phone)), 'devices converge');
});

test('edits made after the restore still win as usual', async () => {
  const { board, backup, phone } = await scenario();
  const restored = B.restoreFromBackup(board, backup);
  await tick();
  const later = structuredClone(mergeBoards(phone, restored));
  B.updateCard(later, byTitle(later, 'B').id, { title: 'B edited after restore' });
  const a = byTitle(later, 'A');
  B.setChecklistItemDone(later, a.id, B.liveTasks(a)[0].id, true);
  const merged = mergeBoards(restored, later);
  assert.deepEqual(live(merged), ['A', 'B edited after restore']);
  assert.equal(liveTaskTexts(byTitle(merged, 'A')), 't1✓');
});

test('backup summary', async () => {
  const { backup } = await scenario();
  const s = B.backupSummary(backup);
  assert.equal(s.columns, 3);
  assert.equal(s.cards, 2);
  assert.equal(s.archived, 0);
  assert.ok(s.lastChanged);
});
