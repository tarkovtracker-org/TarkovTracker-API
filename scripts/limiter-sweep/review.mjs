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
import { runWave } from './core.mjs';
export async function recoverRecorded(state, token, createTransport) {
  if (!token || !state.pending?.apply || !Number.isFinite(Date.parse(state.pending.completedAt))) {
    throw new Error('Expected a recorded apply and readback credential');
  }
  const { verify } = createTransport(state, token);
  return runWave(state, { verify, shouldStop: () => true, record: () => {}, save: () => {} }, 1);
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
