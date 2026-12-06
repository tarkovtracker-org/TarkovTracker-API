import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
const MAX_ENVELOPE = 1_000_000;
function parameters(encodedKey, context) {
  if (!/^[A-Za-z0-9_-]{43}$/.test(encodedKey ?? '') || !/^(initial|run):[1-9][0-9]*$/.test(context)) {
    throw new Error('Invalid checkpoint encryption settings');
  }
  return [Buffer.from(encodedKey, 'base64url'), Buffer.from(`tarkovtracker-limiter-sweep:v1:${context}`)];
}
export function seal(value, encodedKey, context) {
  const [key, aad] = parameters(encodedKey, context);
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce).setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]);
  const envelope = Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]).toString('base64url');
  if (envelope.length > MAX_ENVELOPE) throw new Error('Checkpoint envelope exceeds its limit');
  return envelope;
}
export function unseal(envelope, encodedKey, context) {
  const [key, aad] = parameters(encodedKey, context);
  if (envelope.length < 39 || envelope.length > MAX_ENVELOPE || !/^[A-Za-z0-9_-]+$/.test(envelope)) {
    throw new Error('Malformed checkpoint envelope');
  }
  const bytes = Buffer.from(envelope, 'base64url');
  const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12)).setAAD(aad);
  decipher.setAuthTag(bytes.subarray(12, 28));
  return JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString('utf8'));
}
