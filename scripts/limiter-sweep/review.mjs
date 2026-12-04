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
  return { batch: state.pages + 1, version: state.version, listed, candidates, processed, counts,
    matchesReviewedPage: dry ? listed === dry.listed && nextCursor === dry.nextCursor &&
      candidates === dry.candidates && processed === dry.processed : null };
}
