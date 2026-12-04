import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { seal, unseal } from './seal.mjs';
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
      env: { ...process.env, LIM_SWEEP_KEY: key }, encoding: 'utf8',
    });
  }
  try {
    writeFileSync(input, seal({ state }, key, 'run:123'));
    assert.equal(run('124').status, 1);
    assert.equal(run('123').status, 0);
    assert.deepEqual(unseal(readFileSync(output, 'utf8'), key, 'initial').state, state);
    writeFileSync(input, seal({ state: { ...state, pending: { apply: null } } }, key, 'run:123'));
    assert.equal(run('123').status, 1);
  } finally {
    rmSync(input, { force: true });
    rmSync(output, { force: true });
    rmdirSync(dir);
  }
});
