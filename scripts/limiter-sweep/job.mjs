import { appendFileSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { count, runWave } from './core.mjs';
import { createTransport } from './transport.mjs';
import { seal, unseal } from './seal.mjs';
const { CLOUDFLARE_API_TOKEN: token, LIM_SWEEP_KEY: key, GITHUB_RUN_ID: runId } = process.env;
delete process.env.LIM_SWEEP_KEY;
const [, , command, input, output, priorRunId] = process.argv;
function write(path, content) {
  writeFileSync(path + '.staged', content, { mode: 0o600, flush: true });
  renameSync(path + '.staged', path);
}
function validate(state) {
  if (!state || state.account !== 'fe638e80cee39a738275d92348d02bd4' ||
      state.namespace !== '832c68d546974f9884747962b5efe97d' ||
      !/^[a-f0-9-]{36}$/.test(state.version) || typeof state.done !== 'boolean' ||
      ![10, 25, 50, 100].includes(state.limit) || !Array.isArray(state.recentCursors) ||
      ![state.pages, state.listed, state.processed, state.deleted, state.steady].every(n => Number.isSafeInteger(n) && n >= 0) ||
      !(state.cursor === null || (typeof state.cursor === 'string' && state.cursor.length > 0 &&
        state.cursor.length <= 4096 && !/[\r\n\x00]/.test(state.cursor)))) {
    throw new Error('Invalid production checkpoint');
  }
  return state;
}
function summary(state) {
  return { batches: state.pages, listed: state.listed, inspected: state.processed, deleted: state.deleted,
    complete: state.done, pending: Boolean(state.pending) };
}
function priorCheckpoint(run) {
  if (!/^[0-9]+$/.test(run ?? '')) throw new Error('Expected the original workflow run ID');
  return validate(unseal(readFileSync(input, 'utf8').trim(), key, `run:${run}`).state);
}
function reviewPending(run) {
  const state = priorCheckpoint(run);
  if (!token || !state.pending || state.pending.cursor !== state.cursor ||
      state.pending.version !== state.version) throw new Error('Expected a matching pending apply and readback credential');
  const { dry, limit } = state.pending;
  const result = createTransport(state, token).maintain({ mode: 'dry-run', cursor: state.cursor, limit });
  if (!result.ok || result.receipt.version !== state.version || result.receipt.mode !== 'dry-run') {
    throw new Error('The pending cursor did not return a successful dry-run receipt');
  }
  const { nextCursor, listed, candidates, processed, counts } = result.receipt;
  console.log(JSON.stringify({ batch: state.pages + 1, version: state.version, listed, candidates, processed,
    matchesReviewedPage: listed === dry.listed && nextCursor === dry.nextCursor, counts }));
}
async function slice(initial) {
  if (!token || !/^[0-9]+$/.test(runId ?? '') || !process.env.GITHUB_STEP_SUMMARY) {
    throw new Error('Missing hosted sweep settings');
  }
  const context = `run:${runId}`;
  const payload = unseal(readFileSync(input, 'utf8').trim(), key, initial ? 'initial' : context);
  let state = validate(payload.state);
  if (state.pending) throw new Error('Review the pending intent before starting a new slice');
  let recent = payload.recent ?? [];
  const transport = createTransport(state, token);
  const budget = Date.now() + 4.5 * 60 * 60_000;
  const save = (next) => {
    write(output, seal({ state: next, recent }, key, context));
    state = next;
  };
  const record = (entry) => {
    appendFileSync(output + '.events', seal(entry, key, context) + '\n', { mode: 0o600, flush: true });
    recent = [...recent.slice(-3), entry];
    save(state);
  };
  const io = { ...transport, save, record, now: () => new Date().toISOString(), shouldStop: () => Date.now() >= budget };
  await transport.verify(new Date(Date.now() - 3 * 60_000).toISOString());
  save(state);
  let recoveredCursor;
  let verifiedRetryCursor;
  while (!state.done && !io.shouldStop()) {
    const before = state.pages;
    try {
      await runWave(state, io, 60);
    } catch (error) {
      if (state.pending?.apply && verifiedRetryCursor !== state.cursor &&
          /^(The verification window did not contain ordinary API reads and writes|Verification transport failed at )/.test(error.message)) {
        verifiedRetryCursor = state.cursor;
        await runWave(state, { ...io, shouldStop: () => true }, 1);
        continue;
      }
      const [dry, apply] = recent.slice(-2);
      if (!state.pending || state.pending.apply || recoveredCursor === state.cursor ||
          !dry || !apply || dry.event !== 'dry-run' || apply.event !== 'apply' ||
          dry.page !== state.pages + 1 || dry.page !== apply.page || dry.cursor !== state.cursor || dry.cursor !== apply.cursor ||
          !isDeepStrictEqual(dry.result?.receipt, state.pending.dry) || !apply.result?.receipt || apply.result.timedOut) throw error;
      const receipt = apply.result.receipt;
      const partial = apply.result.exit === 1 && receipt.counts?.error > 0;
      const expired = apply.result.ok && count(receipt, 'deleted') > count(state.pending.dry, 'eligible');
      if (!partial && !expired) throw error;
      recoveredCursor = state.cursor;
      await runWave(state, { ...io, findPendingReceipt: () => receipt, recoverExpired: expired,
        shouldStop: () => partial || io.shouldStop() }, 1);
    }
    if (state.pages < before) throw new Error('Checkpoint moved backwards');
  }
  await transport.verify(new Date(Date.now() - 3 * 60_000).toISOString());
  const result = summary(state);
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, `\n\`\`\`json\n${JSON.stringify(result, null, 2)}\n\`\`\`\n`);
  appendFileSync(process.env.GITHUB_OUTPUT, `complete=${result.complete}\n`);
}
try {
  if (command === 'seal-initial' || command === 'reseal') {
    const state = command === 'seal-initial' ? validate(JSON.parse(readFileSync(input, 'utf8'))) : priorCheckpoint(priorRunId);
    if (state.pending || state.done) throw new Error('The initial checkpoint must be clean and incomplete');
    write(output, seal({ state }, key, 'initial'));
  } else if (command === 'initial' || command === 'continue') {
    await slice(command === 'initial');
  } else if (command === 'review-pending') {
    reviewPending(output);
  } else {
    throw new Error('Invalid sweep command');
  }
} catch {
  console.error('Limiter sweep stopped. Review the checkpoint and any pending apply before a new run.');
  process.exitCode = 1;
}
