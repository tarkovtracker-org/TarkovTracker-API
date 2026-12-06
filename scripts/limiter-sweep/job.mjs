import { appendFileSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { count, runWave } from './core.mjs';
import { createTransport } from './transport.mjs';
import { acceptUnknown, recoverRecorded, reviewPage } from './review.mjs';
import { seal, unseal } from './seal.mjs';
const { CLOUDFLARE_API_TOKEN: token, LIM_SWEEP_KEY: key, GITHUB_RUN_ID: runId, GITHUB_RUN_NUMBER: runNumber } = process.env;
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
    unreceiptedApplies: state.unreceiptedApplies ?? 0, complete: state.done, pending: Boolean(state.pending) };
}
function priorPayload(run) {
  if (!/^[0-9]+$/.test(run ?? '')) throw new Error('Expected the original workflow run ID');
  return unseal(readFileSync(input, 'utf8').trim(), key, `run:${run}`);
}
async function slice(initial) {
  if (!token || !/^[0-9]+$/.test(runId ?? '') || !process.env.GITHUB_STEP_SUMMARY) {
    throw new Error('Missing hosted sweep settings');
  }
  const context = `run:${runId}`;
  const payload = unseal(readFileSync(input, 'utf8').trim(), key, initial ? `initial:${runNumber}` : context);
  let state = validate(payload.state);
  if (state.pending) throw new Error('Review the pending intent before starting a new slice');
  const canaryTarget = initial ? state.pages + 1 : Infinity;
  const continuationLimit = state.limit;
  const canaryLimit = Math.min(25, continuationLimit);
  if (initial) state = { ...state, limit: canaryLimit, steady: 0 };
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
  const io = { ...transport, save, record, now: () => new Date().toISOString(),
    shouldStop: () => state.pages >= canaryTarget || Date.now() >= budget };
  await transport.verify(new Date(Date.now() - 3 * 60_000).toISOString());
  save(state);
  let recoveredCursor;
  let verifiedRetryCursor;
  while (!state.done && !io.shouldStop()) {
    const before = state.pages;
    try {
      await runWave(state, io, initial ? 1 : 60);
    } catch (error) {
      if (state.pending?.apply && verifiedRetryCursor !== state.cursor &&
          /^(The 30-minute verification window did not contain authenticated API reads and writes|Verification transport failed at |Pages deployment changed during verification)/.test(error.message)) {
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
      if (initial && partial) throw new Error('The hosted canary reported a partial apply');
    }
    if (state.pages < before) throw new Error('Checkpoint moved backwards');
  }
  if (initial && state.pages !== canaryTarget) throw new Error('The hosted canary did not reach a verified checkpoint');
  await transport.verify(new Date(Date.now() - 3 * 60_000).toISOString());
  if (initial && state.limit === canaryLimit) save({ ...state, limit: continuationLimit, steady: 0 });
  const result = summary(state);
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, `\n\`\`\`json\n${JSON.stringify(result, null, 2)}\n\`\`\`\n`);
  appendFileSync(process.env.GITHUB_OUTPUT, `complete=${result.complete}\n`);
}
try {
  if (command === 'seal-initial' || command === 'reseal') {
    const state = command === 'seal-initial' ? validate(JSON.parse(readFileSync(input, 'utf8'))) : validate(priorPayload(priorRunId).state);
    if (state.pending || state.done) throw new Error('The initial checkpoint must be clean and incomplete');
    write(output, seal({ state }, key, `initial:${runNumber}`));
  } else if (command === 'initial' || command === 'continue') {
    await slice(command === 'initial');
  } else if (command === 'review-pending' || command === 'review-checkpoint') {
    console.log(JSON.stringify(reviewPage(validate(priorPayload(output).state), token, createTransport, command === 'review-pending')));
  } else if (command === 'recover-recorded' || command === 'accept-unknown-apply') {
    const payload = priorPayload(priorRunId);
    const state = validate(payload.state);
    const recovered = command === 'recover-recorded' ? await recoverRecorded({ ...payload, state }, token, createTransport)
      : await acceptUnknown({ ...payload, state }, token, createTransport);
    if (!recovered.done) write(output, seal({ state: recovered }, key, `initial:${runNumber}`));
    console.log(JSON.stringify(summary(recovered)));
  } else {
    throw new Error('Invalid sweep command');
  }
} catch (error) {
  const message = error instanceof Error ? error.message : '';
  const reason = /^(Invalid production checkpoint|The approved Worker or Pages deployment or binding changed|The 30-minute verification window did not contain authenticated API reads and writes|Pages deployment changed during verification|Production telemetry showed elevated API or limiter failures|API or Pages smoke probe did not match the live baseline|The apply receipt did not match the reviewed page|Apply exited unsuccessfully\. Its outcome requires review\.|The hosted canary did not reach a verified checkpoint|The hosted canary reported a partial apply|Inventory cursor did not advance)$/.test(message)
    ? message : 'The operation could not be verified';
  console.error(`Limiter sweep stopped. ${reason} Review the checkpoint and any pending apply before a new run.`);
  process.exitCode = 1;
}
