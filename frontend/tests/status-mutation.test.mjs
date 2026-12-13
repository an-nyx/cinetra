import { test } from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { createStatusMutation, effectiveStatus } from '../src/lib/status-mutation.mjs';

/** A fake server: each save waits for the test to answer it, and records the order requests arrive in. */
function harness(initial = { status: 'watching', completed: false }) {
  let shown = initial;
  const sent = [], answers = [], settled = [], failures = [];
  let stored = initial;
  const mutation = createStatusMutation({
    confirmed: initial,
    save: status => new Promise((resolve, reject) => { sent.push(status); answers.push({ status, resolve, reject }); }),
    apply: value => { shown = value; },
    settled: result => settled.push(result),
    failed: (error, confirmed) => failures.push({ error, confirmed }),
  });
  const respond = async (index = answers.length - 1, ok = true) => {
    const answer = answers[index];
    if (ok) { stored = { status: answer.status, completed: answer.status === 'completed' }; answer.resolve({ show: stored }); }
    else answer.reject(new Error('offline'));
    for (let i = 0; i < 5; i++) await Promise.resolve();
  };
  return { mutation, sent, settled, failures, respond, shown: () => effectiveStatus(shown), stored: () => effectiveStatus(stored) };
}

test('the chosen status is shown synchronously, before the save answers', () => {
  const h = harness();
  const started = performance.now();
  h.mutation.select('completed');
  const visibleMs = performance.now() - started;
  assert.equal(h.shown(), 'completed');
  assert.deepEqual(h.sent, ['completed']);
  assert.ok(visibleMs < 5, `visible after ${visibleMs}ms`);
  console.log(`optimistic status visibility: ${visibleMs.toFixed(3)}ms (save unresolved)`);
});

test('rapid taps: one request at a time, in order, and the latest choice is what the server stores', async () => {
  const h = harness();
  h.mutation.select('completed');
  h.mutation.select('dropped');
  h.mutation.select('watching');
  h.mutation.select('dropped');
  assert.equal(h.shown(), 'dropped');
  assert.deepEqual(h.sent, ['completed'], 'only one save in flight');
  await h.respond(0);
  assert.equal(h.shown(), 'dropped', 'an intermediate answer never replaces the latest choice on screen');
  assert.deepEqual(h.sent, ['completed', 'dropped'], 'intermediate taps collapse into the latest');
  await h.respond(1);
  assert.equal(h.shown(), 'dropped'); assert.equal(h.stored(), 'dropped');
  assert.equal(h.settled.length, 1, 'settles once, with the final answer');
  assert.equal(h.mutation.pending, false);
});

test('tapping back to the status the server already holds sends nothing more', async () => {
  const h = harness();
  h.mutation.select('completed');
  h.mutation.select('dropped');
  h.mutation.select('completed');
  await h.respond(0);
  assert.deepEqual(h.sent, ['completed']);
  assert.equal(h.shown(), 'completed'); assert.equal(h.settled.length, 1);
});

test('a failed save rolls back to the last confirmed status and drops queued taps', async () => {
  const h = harness({ status: 'completed', completed: true });
  h.mutation.select('dropped');
  h.mutation.select('watching');
  await h.respond(0, false);
  assert.equal(h.shown(), 'completed');
  assert.equal(h.failures.length, 1);
  assert.equal(effectiveStatus(h.failures[0].confirmed), 'completed');
  assert.deepEqual(h.sent, ['dropped'], 'nothing else is sent after a failure');
  // A retry works normally afterwards.
  h.mutation.select('dropped');
  await h.respond(1);
  assert.equal(h.shown(), 'dropped'); assert.equal(h.stored(), 'dropped');
});

test('failure after an earlier success rolls back to that confirmed status, not the original', async () => {
  const h = harness();
  h.mutation.select('completed');
  await h.respond(0);
  h.mutation.select('dropped');
  await h.respond(1, false);
  assert.equal(h.shown(), 'completed');
});

test('a legacy completion (status null, completed flag) is restored exactly', async () => {
  const legacy = { status: null, completed: true };
  let shown = null;
  let reject;
  const m = createStatusMutation({ confirmed: legacy, save: () => new Promise((_, r) => { reject = r; }), apply: v => { shown = v; }, settled: () => {}, failed: () => {} });
  m.select('dropped');
  reject(new Error('500'));
  for (let i = 0; i < 5; i++) await Promise.resolve();
  assert.deepEqual(shown, { status: null, completed: true });
});

test('answers after dispose (dialog closed or switched show) change nothing', async () => {
  const h = harness();
  h.mutation.select('dropped');
  h.mutation.dispose();
  await h.respond(0);
  assert.equal(h.settled.length, 0);
  h.mutation.select('completed');
  assert.deepEqual(h.sent, ['dropped'], 'a disposed controller sends nothing');
});

test('observe: an automatic change becomes the rollback point only while idle', async () => {
  const h = harness();
  h.mutation.observe({ status: 'completed', completed: true });
  assert.equal(effectiveStatus(h.mutation.confirmed), 'completed');
  h.mutation.select('dropped');
  h.mutation.observe({ status: 'watching', completed: false });
  assert.equal(effectiveStatus(h.mutation.confirmed), 'completed', 'ignored while a choice is pending');
  await h.respond(0, false);
  assert.equal(h.shown(), 'completed');
});

test('the server answer wins over the optimistic value when they differ', async () => {
  let shown = null, resolve;
  const m = createStatusMutation({ confirmed: { status: 'watching', completed: false }, save: () => new Promise(r => { resolve = r; }), apply: v => { shown = v; }, settled: () => {}, failed: () => {} });
  m.select('dropped');
  resolve({ show: { status: 'completed', completed: true } });
  for (let i = 0; i < 5; i++) await Promise.resolve();
  assert.equal(effectiveStatus(shown), 'completed');
});

// ---- Server rows merged into page state (Home, Shows, Upcoming, floating search, Watch Room) ----
import { mergeShowRows, replaceShowRow } from '../src/lib/show-library.ts';
const row = (status, updatedAt, extra = {}) => ({ id: 's1', status, completed: status === 'completed', updatedAt, ...extra });

test('regression: an older server row never replaces a newer one (stale library read, stale poll)', () => {
  const shown = [row('dropped', '2026-12-12T22:14:26.600Z')];
  assert.equal(mergeShowRows(shown, [row('watching', '2026-12-12T22:10:00.000Z')])[0].status, 'dropped', 'stale library read');
  assert.equal(replaceShowRow(shown, row('watching', '2026-12-12T22:10:00.000Z'))[0].status, 'dropped', 'stale single-row answer');
  assert.equal(replaceShowRow(shown, row('completed', '2026-12-12T22:20:00.000Z'))[0].status, 'completed', 'newer server row wins (automatic change, other device)');
  assert.deepEqual(mergeShowRows(shown, []), [], 'a show removed on the server disappears');
  assert.equal(mergeShowRows([], [row('watching', '2026-12-12T22:00:00.000Z')])[0].status, 'watching', 'new rows are added');
});

test('an optimistic choice (same server version) survives a read that started before its save', async () => {
  // On screen: the optimistic Dropped patched onto the row last read (version T0). A read issued before the PUT
  // committed answers with the same T0 row: it must not bring Watching back. The save's answer (T1) then wins.
  const optimistic = [row('dropped', '2026-12-12T22:00:00.000Z', { favorite: true })];
  const staleRead = mergeShowRows(optimistic, [row('watching', '2026-12-12T22:00:00.000Z', { favorite: false })]);
  assert.deepEqual([staleRead[0].status, staleRead[0].favorite], ['dropped', true], 'status and favorite optimistic edits kept');
  assert.equal(replaceShowRow(staleRead, row('dropped', '2026-12-12T22:00:01.000Z'))[0].updatedAt, '2026-12-12T22:00:01.000Z', 'the save answer replaces it');
});

test('a reread after a failed save replaces the local rollback even at the same version; unchanged lists keep identity', () => {
  const rolledBack = [row('watching', '2026-12-12T22:00:01.000Z')];       // rollback patched onto the committed T1 row
  assert.equal(replaceShowRow(rolledBack, row('dropped', '2026-12-12T22:00:01.000Z'))[0].status, 'watching', 'tie keeps the row on screen');
  assert.equal(replaceShowRow(rolledBack, row('dropped', '2026-12-12T22:00:01.000Z'), true)[0].status, 'dropped', 'forced reread is the truth');
  assert.equal(replaceShowRow(rolledBack, row('watching', '2026-12-12T21:00:00.000Z')), rolledBack, 'older row: same list (no re-render)');
  assert.equal(replaceShowRow(rolledBack, { ...row('dropped', 'x'), id: 'other' }), rolledBack, 'unknown row: same list');
});

test('a failed save reports the value it tried to store', async () => {
  let reject, attempted;
  const m = createStatusMutation({ confirmed: { status: 'watching', completed: false }, save: () => new Promise((_, r) => { reject = r; }), apply: () => {}, settled: () => {}, failed: (_e, _c, a) => { attempted = a; } });
  m.select('dropped');
  reject(new Error('timeout'));
  for (let i = 0; i < 5; i++) await Promise.resolve();
  assert.deepEqual(attempted, { status: 'dropped', completed: false });
});
