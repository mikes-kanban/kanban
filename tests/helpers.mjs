// Small builders for test boards. Fake data only.

// A fixed timestamp `m` minutes into the test day, so "newer" is easy to read.
export const T = (m) => `2026-11-27T10:${String(m).padStart(2, '0')}:00.000Z`;

export const col = (id, m, extra = {}) => ({ id, name: id, order: 0, limit: 0, updatedAt: T(m), deleted: false, ...extra });

export const card = (id, columnId, m, extra = {}) => ({
  id, columnId, title: id, notes: '', order: 0, updatedAt: T(m), deleted: false,
  archived: false, comments: [], checklist: [], ...extra,
});

export const task = (id, m, extra = {}) => ({ id, text: id, done: false, updatedAt: T(m), deleted: false, ...extra });

export const comment = (id, m, extra = {}) => ({ id, text: id, createdAt: T(m), deleted: false, ...extra });

export const board = (columns, cards) => ({ schema: 1, columns, cards });

export const find = (b, id) => b.cards.find((c) => c.id === id);

export const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// Lets the clock move on, so the next mutation gets a later updatedAt.
export const tick = () => new Promise((resolve) => setTimeout(resolve, 5));
