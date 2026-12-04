import test from 'node:test';
import assert from 'node:assert/strict';
import { runWave } from './core.mjs';
const seed = () => ({ cursor: 'input', version: 'version', pages: 0, listed: 0, processed: 0, deleted: 0,
  limit: 25, steady: 0, pending: null, done: false, recentCursors: [] });
const response = (mode, nextCursor, eligible = true) => ({
  ok: true, receipt: { version: 'version', mode, listed: 25, candidates: 1, processed: 1, nextCursor,
    counts: { [eligible ? 'fixed:' + (mode === 'apply' ? 'deleted' : 'eligible') : 'fixed:active']: 1 } },
});
function fixture(results) {
  const calls = [];
  const writes = [];
  return { calls, writes, io: {
    shouldStop: () => false,
    record: (x) => calls.push(x.event),
    save: (x) => { calls.push(x.pending ? 'save-pending' : 'save'); writes.push(structuredClone(x)); },
    verifyIdentity: () => calls.push('identity'),
    verify: () => { calls.push('verify'); return { api: 200 }; },
    now: () => '2026-12-03T18:00:00.000Z',
    maintain: (job) => { calls.push(job.mode + '/' + job.limit + '/' + job.cursor); return results.shift(); },
  } };
}
test('journals apply intent before running, then verifies before advancing', async () => {
  const f = fixture([response('dry-run', 'next'), response('apply', 'next'),
    response('dry-run', null, false)]);
  const end = await runWave(seed(), f.io, 5);
  assert.equal(end.done, true);
  assert.equal(end.deleted, 1);
  assert.equal(end.pages, 2);
  assert.deepEqual(f.calls, ['identity', 'dry-run/25/input', 'dry-run', 'identity', 'save-pending',
    'apply/25/input', 'apply', 'save-pending', 'verify', 'verified', 'save',
    'identity', 'dry-run/25/next', 'dry-run', 'verify', 'verified', 'save']);
});
test('shrinks a failed dry run at the same cursor', async () => {
  const f = fixture([{ ok: false }, { ...response('dry-run', 'next', false), receipt: {
    ...response('dry-run', 'next', false).receipt, listed: 10,
  } }]);
  const end = await runWave(seed(), f.io, 1);
  assert.equal(end.limit, 10);
  assert.equal(end.cursor, 'next');
  assert.deepEqual(f.calls.filter(x => x.includes('/')), ['dry-run/25/input', 'dry-run/10/input']);
});
test('does not replay an apply with an uncertain outcome', async () => {
  const f = fixture([response('dry-run', 'next'), { ok: false, receipt: null }]);
  await assert.rejects(runWave(seed(), f.io, 1), /Apply exited unsuccessfully/);
  const pending = f.writes.at(-1);
  assert.equal(pending.cursor, 'input');
  assert.equal(pending.pending.apply, null);
  const resume = fixture([]);
  await assert.rejects(runWave(pending, resume.io, 1), /outcome is uncertain/);
  assert.deepEqual(resume.calls, []);
});
test('resumes verification of a recorded apply without applying it again', async () => {
  const f = fixture([response('dry-run', 'next'), response('apply', 'next')]);
  f.io.verify = () => { throw new Error('smoke failed'); };
  await assert.rejects(runWave(seed(), f.io, 1), /smoke failed/);
  const pending = f.writes.at(-1);
  assert.equal(pending.cursor, 'input');
  assert.equal(pending.pending.apply.counts['fixed:deleted'], 1);
  const resume = fixture([]);
  const end = await runWave(pending, resume.io, 1);
  assert.equal(end.deleted, 1);
  assert.equal(end.cursor, 'next');
  assert.equal(end.pending, null);
  assert.deepEqual(resume.calls, ['verify', 'verified', 'save']);
});
test('reconciles a reported partial apply and requires a fresh dry run at the same cursor', async () => {
  const reviewed = response('dry-run', 'next').receipt;
  reviewed.processed = reviewed.candidates = 2;
  reviewed.counts['fixed:eligible'] = 2;
  const partial = { ...reviewed, mode: 'apply', processed: 1, counts: { 'fixed:deleted': 1, error: 1 } };
  const pending = { cursor: 'input', limit: 25, version: 'version', dry: reviewed, apply: null, at: 'time' };
  const f = fixture([response('dry-run', 'next'), response('apply', 'next')]);
  f.io.findPendingReceipt = () => { f.calls.push('read-partial'); return partial; };
  const end = await runWave({ ...seed(), pending }, f.io, 1);
  assert.equal(end.deleted, 2);
  assert.equal(end.cursor, 'next');
  assert.equal(end.pending, null);
  assert.deepEqual(f.calls, ['read-partial', 'verify', 'reconciled-partial', 'save',
    'identity', 'dry-run/25/input', 'dry-run', 'identity', 'save-pending', 'apply/25/input',
    'apply', 'save-pending', 'verify', 'verified', 'save']);
});
test('keeps the original intent when a partial receipt has inconsistent identity or counts', async () => {
  const dry = response('dry-run', 'next').receipt;
  const pending = { cursor: 'input', limit: 25, version: 'version', dry, apply: null, at: 'time' };
  const receipt = { ...dry, mode: 'apply', processed: 0, counts: { error: 1 } };
  for (const invalid of [{ ...receipt, version: 'other' }, { ...receipt, nextCursor: 'other' },
    { ...receipt, counts: { 'fixed:deleted': 1, error: 1 } }]) {
    const f = fixture([]);
    f.io.findPendingReceipt = () => invalid;
    await assert.rejects(runWave({ ...seed(), pending }, f.io, 1), /apply receipt did not match/);
    assert.deepEqual(f.calls, []);
    assert.deepEqual(f.writes, []);
  }
});
test('reviews the same page before accounting for a partial receipt with additional expiries', async () => {
  const dry = { ...response('dry-run', 'next').receipt, candidates: 3, processed: 3,
    counts: { 'fixed:eligible': 1, 'fixed:active': 2 } };
  const partial = { ...dry, mode: 'apply', processed: 2, counts: { 'fixed:deleted': 2, error: 1 } };
  const pending = { cursor: 'input', limit: 25, version: 'version', dry, apply: null, at: 'time' };
  const f = fixture([response('dry-run', 'next', false)]);
  f.io.findPendingReceipt = () => partial;
  f.io.shouldStop = () => true;
  const end = await runWave({ ...seed(), pending }, f.io, 1);
  assert.equal(end.cursor, 'input');
  assert.equal(end.deleted, 2);
  assert.equal(end.pending, null);
  assert.deepEqual(f.calls, ['identity', 'dry-run/25/input', 'reconcile-expired-dry-run', 'verify', 'reconciled-partial', 'save']);
});
test('never applies after deployment readback fails or cursor does not advance', async () => {
  const f = fixture([response('dry-run', 'next')]);
  let checks = 0;
  f.io.verifyIdentity = () => { if (++checks === 2) throw new Error('deployment changed'); };
  await assert.rejects(runWave(seed(), f.io, 1), /deployment changed/);
  assert.deepEqual(f.calls, ['dry-run/25/input', 'dry-run']);
  const stuck = fixture([response('dry-run', 'input')]);
  await assert.rejects(runWave(seed(), stuck.io, 1), /cursor did not advance/);
  assert.deepEqual(stuck.calls, ['identity', 'dry-run/25/input', 'dry-run']);
});
test('does not interpret deployment drift as a batch-size failure', async () => {
  const f = fixture([{ ok: false }]);
  let checks = 0;
  f.io.verifyIdentity = () => { if (++checks === 2) throw new Error('deployment changed'); };
  await assert.rejects(runWave(seed(), f.io, 1), /deployment changed/);
  assert.deepEqual(f.calls, ['dry-run/25/input', 'dry-run']);
  assert.deepEqual(f.writes, []);
});
test('retains the old cursor when apply results exceed the reviewed dry run', async () => {
  const returned = response('apply', 'next');
  returned.receipt.processed = returned.receipt.candidates = 2;
  returned.receipt.counts['fixed:deleted'] = 2;
  const f = fixture([response('dry-run', 'next'), returned]);
  f.io.save = (state) => f.writes.push(state);
  await assert.rejects(runWave(seed(), f.io, 1), /apply receipt did not match/);
  assert.equal(f.writes.at(-1).cursor, 'input');
  assert.equal(f.writes.at(-1).pending.apply, null);
});
test('requires traffic after apply completion', async () => {
  const f = fixture([response('dry-run', 'next'), response('apply', 'next')]);
  const maintain = f.io.maintain;
  let finishedApply = false;
  f.io.maintain = (job) => {
    const result = maintain(job);
    if (job.mode === 'apply') finishedApply = true;
    return result;
  };
  f.io.now = () => finishedApply ? 'after apply' : 'before apply';
  f.io.verify = (at) => { assert.equal(at, 'after apply'); return { api: 200 }; };
  const end = await runWave(seed(), f.io, 1);
  assert.equal(end.cursor, 'next');
});
test('reconciles an active-to-expired transition only after an empty same-page dry run', async () => {
  const dry = response('dry-run', 'next', false).receipt;
  const apply = response('apply', 'next').receipt;
  const pending = { cursor: 'input', limit: 25, version: 'version', dry, apply: null, at: 'time' };
  const fresh = response('dry-run', 'next', false);
  fresh.receipt.counts = { 'unknown:empty': 1 };
  const f = fixture([fresh]);
  Object.assign(f.io, { recoverExpired: true, findPendingReceipt: () => apply });
  const end = await runWave({ ...seed(), pending }, f.io, 1);
  assert.equal(end.cursor, 'next');
  assert.equal(end.deleted, 1);
  assert.deepEqual(f.calls, ['identity', 'dry-run/25/input', 'reconcile-expired-dry-run',
    'verify', 'verified', 'save']);
  const reclaimed = fixture([{ ok: true, receipt: { ...fresh.receipt, candidates: 0, processed: 0, counts: {} } }]);
  Object.assign(reclaimed.io, { recoverExpired: true, findPendingReceipt: () => apply });
  assert.equal((await runWave({ ...seed(), pending }, reclaimed.io, 1)).deleted, 1);
  const unchanged = { ...dry, candidates: 2, processed: 2, counts: { 'fixed:active': 2 } };
  const oneExpired = { ...apply, candidates: 2, processed: 2, counts: { 'fixed:deleted': 1, 'fixed:active': 1 } };
  const remaining = fixture([{ ok: true, receipt: { ...unchanged,
    counts: { 'unknown:empty': 1, 'fixed:active': 1 } } }]);
  Object.assign(remaining.io, { recoverExpired: true, findPendingReceipt: () => oneExpired });
  const resumed = await runWave({ ...seed(), pending: { ...pending, dry: unchanged } }, remaining.io, 1);
  assert.equal(resumed.deleted, 1);
  assert.equal(resumed.cursor, 'next');
  for (const changed of [{ ...fresh.receipt, nextCursor: 'other' },
    { ...fresh.receipt, counts: { 'fixed:active': 1 } }]) {
    const probe = fixture([{ ok: true, receipt: changed }]);
    Object.assign(probe.io, { recoverExpired: true, findPendingReceipt: () => apply });
    await assert.rejects(runWave({ ...seed(), pending }, probe.io, 1), /apply receipt did not match/);
    assert.deepEqual(probe.writes, []);
  }
});
test('never advances when the apply receipt reports a different version', async () => {
  const changed = response('apply', 'next');
  changed.receipt.version = 'unreviewed-version';
  const f = fixture([response('dry-run', 'next'), changed]);
  await assert.rejects(runWave(seed(), f.io, 1), /apply receipt did not match/);
  assert.equal(f.writes.at(-1).cursor, 'input');
  assert.equal(f.writes.at(-1).pending.apply, null);
  assert.ok(!f.calls.includes('verify'));
});
test('stops when the apply listed the same page but saw a different candidate count', async () => {
  const dry = response('dry-run', 'next');
  const apply = response('apply', 'next');
  apply.receipt.candidates++;
  apply.receipt.processed++;
  apply.receipt.counts['unknown:empty'] = 1;
  const f = fixture([dry, apply]);
  await assert.rejects(runWave(seed(), f.io, 1), /apply receipt did not match/);
  assert.equal(f.writes.at(-1).cursor, 'input');
  assert.equal(f.writes.at(-1).pending.apply, null);
});
test('records the healthy Pages deployment observed after a batch', async () => {
  const f = fixture([response('dry-run', 'next', false)]);
  f.io.verify = () => ({ pagesVersion: 'new-pages' });
  const end = await runWave({ ...seed(), pagesVersion: 'old-pages' }, f.io, 1);
  assert.equal(end.pagesVersion, 'new-pages');
  assert.equal(end.cursor, 'next');
});
