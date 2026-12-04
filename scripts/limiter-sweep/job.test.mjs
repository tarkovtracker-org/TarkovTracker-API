import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { seal, unseal } from './seal.mjs';
import { reviewPage } from './review.mjs';
test('reseals clean checkpoints for a new dispatch and rejects pending or foreign checkpoints', () => {
  const dir = mkdtempSync(join(tmpdir(), 'limiter-reseal-test-'));
  const input = join(dir, 'input.sealed');
  const output = join(dir, 'output.sealed');
  const key = randomBytes(32).toString('base64url');
  const state = { account: 'fe638e80cee39a738275d92348d02bd4', namespace: '832c68d546974f9884747962b5efe97d',
    version: '12345678-1234-1234-1234-123456789abc', pages: 1, listed: 10, processed: 8, deleted: 7, steady: 1,
    limit: 10, cursor: 'opaque', pending: null, done: false, recentCursors: [] };
  function run(id) {
    return spawnSync(process.execPath, [join(import.meta.dirname, 'job.mjs'), 'reseal', input, output, id], {
      env: { ...process.env, LIM_SWEEP_KEY: key, GITHUB_RUN_NUMBER: '8' }, encoding: 'utf8',
    });
  }
  try {
    writeFileSync(input, seal({ state }, key, 'run:123'));
    assert.equal(run('124').status, 1);
    assert.equal(run('123').status, 0);
    assert.deepEqual(unseal(readFileSync(output, 'utf8'), key, 'initial:8').state, state);
    writeFileSync(input, seal({ state: { ...state, pending: { apply: null } } }, key, 'run:123'));
    assert.equal(run('123').status, 1);
  } finally {
    rmSync(input, { force: true });
    rmSync(output, { force: true });
    rmdirSync(dir);
  }
});
test('reviews only the exact saved cursor and rejects apply receipts', () => {
  const dry = { version: 'version', mode: 'dry-run', listed: 10, candidates: 1, processed: 1, nextCursor: 'next',
    counts: { 'fixed:eligible': 1 } };
  const state = { version: 'version', cursor: 'opaque', pages: 4, limit: 100,
    pending: { cursor: 'opaque', version: 'version', limit: 10, dry } };
  const transport = (receipt) => () => ({ maintain: (input) => {
    assert.deepEqual(input, { mode: 'dry-run', cursor: 'opaque', limit: 10 });
    return { ok: true, receipt };
  } });
  assert.equal(reviewPage(state, 'token', transport(dry), true).matchesReviewedPage, true);
  const changed = { ...dry, candidates: 0, processed: 0, counts: {} };
  assert.equal(reviewPage(state, 'token', transport(changed), true).matchesReviewedPage, false);
  assert.throws(() => reviewPage(state, 'token', transport({ ...dry, mode: 'apply' }), true), /dry-run receipt/);
  assert.throws(() => reviewPage(state, null, transport(dry), true), /readback credential/);
  assert.throws(() => reviewPage({ ...state, pending: null }, 'token', transport(dry), true), /reviewed cursor/);
  assert.throws(() => reviewPage({ ...state, cursor: 'other' }, 'token', transport(dry), true), /reviewed cursor/);
});
