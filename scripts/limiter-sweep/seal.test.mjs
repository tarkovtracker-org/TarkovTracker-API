import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import { seal, unseal } from './seal.mjs';
test('protects the cursor and rejects checkpoints copied from other workflow runs', () => {
  const key = randomBytes(32).toString('base64url');
  const state = { cursor: 'private-position', deleted: 23 };
  const sealed = seal(state, key, 'run:123');
  assert.equal(Buffer.from(sealed, 'base64url').includes(Buffer.from(state.cursor)), false);
  assert.deepEqual(unseal(sealed, key, 'run:123'), state);
  assert.notEqual(seal(state, key, 'run:123'), sealed);
  assert.throws(() => unseal(sealed, key, 'run:124'));
  assert.throws(() => unseal(sealed, key, 'initial:1'));
  const handoff = seal(state, key, 'initial:1');
  assert.deepEqual(unseal(handoff, key, 'initial:1'), state);
  assert.throws(() => unseal(handoff, key, 'initial:2'));
  assert.throws(() => unseal(sealed, randomBytes(32).toString('base64url'), 'run:123'));
  for (const index of [0, 12, 30]) {
    const modified = Buffer.from(sealed, 'base64url');
    modified[index] ^= 1;
    assert.throws(() => unseal(modified.toString('base64url'), key, 'run:123'));
  }
  assert.throws(() => seal('a'.repeat(1_000_000), key, 'run:123'), /exceeds/);
});
