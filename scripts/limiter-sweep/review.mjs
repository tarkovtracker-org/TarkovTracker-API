export function reviewPage(state, token, createTransport, pendingOnly) {
  const pending = state.pending;
  if (!token || state.done || (pendingOnly && !pending) ||
      (pending && (pending.cursor !== state.cursor || pending.version !== state.version))) {
    throw new Error('Expected a reviewed cursor and readback credential');
  }
  const limit = pending?.limit ?? state.limit;
  const result = createTransport(state, token).maintain({ mode: 'dry-run', cursor: state.cursor, limit });
  if (!result.ok || result.receipt?.version !== state.version || result.receipt.mode !== 'dry-run') {
    throw new Error('The cursor did not return a successful dry-run receipt');
  }
  const { nextCursor, listed, candidates, processed, counts } = result.receipt;
  const dry = pending?.dry;
  const matchesPageBounds = dry ? listed === dry.listed && nextCursor === dry.nextCursor : null;
  return { batch: state.pages + 1, version: state.version, listed, candidates, processed, counts,
    matchesPageBounds, matchesReviewedPage: dry ? matchesPageBounds &&
      candidates === dry.candidates && processed === dry.processed : null };
}
import { isDeepStrictEqual } from 'node:util';
import { count, runWave } from './core.mjs';
export async function recoverRecorded({ state, recent = [] }, token, createTransport) {
  const pending = state.pending;
  if (!token || !pending || pending.cursor !== state.cursor || pending.version !== state.version) {
    throw new Error('Expected a recorded apply and readback credential');
  }
  const transport = createTransport(state, token);
  const io = { verify: transport.verify, shouldStop: () => true, record: () => {}, save: () => {},
    now: () => new Date().toISOString() };
  if (pending.apply) return runWave(state, io, 1);
  const index = recent.findLastIndex(entry => entry.event === 'apply' && entry.cursor === state.cursor &&
    entry.page === state.pages + 1 && entry.limit === pending.limit);
  const attempt = recent[index]?.result;
  const dry = recent[index - 1];
  if (dry?.event !== 'dry-run' || dry.cursor !== pending.cursor || dry.limit !== pending.limit ||
      !isDeepStrictEqual(dry.result?.receipt, pending.dry) || !attempt?.receipt || attempt.timedOut) {
    throw new Error('Expected a matching retained apply receipt');
  }
  const receipt = attempt.receipt;
  const apply = { ...receipt, cleanupFailed: false };
  if (apply.counts?.error > 0) return runWave(state, { ...io, findPendingReceipt: () => apply }, 1);
  if (count(apply, 'deleted') > count(pending.dry, 'eligible')) {
    return runWave(state, { ...io, findPendingReceipt: () => apply, recoverExpired: true,
      verifyIdentity: transport.verifyIdentity, maintain: (job) => {
        if (job.mode !== 'dry-run') throw new Error('Recorded recovery only permits a dry run');
        return transport.maintain(job);
      } }, 1);
  }
  return runWave({ ...state, pending: { ...pending, apply, completedAt: io.now() } }, io, 1);
}
export async function acceptUnknown({ state, recent }, token, createTransport) {
  const pending = state.pending;
  if (!pending || pending.apply || recent?.some(event => event.event === 'apply' &&
      event.page === state.pages + 1 && event.cursor === state.cursor && event.result.receipt)) {
    throw new Error('Expected an unresolved apply with no receipt');
  }
  const review = reviewPage(state, token, createTransport, true);
  if (!review.matchesPageBounds) throw new Error('The pending page changed');
  const { verify } = createTransport(state, token);
  await verify(new Date().toISOString());
  return { ...state, pending: null, steady: 0, unreceiptedApplies: (state.unreceiptedApplies ?? 0) + 1 };
}
