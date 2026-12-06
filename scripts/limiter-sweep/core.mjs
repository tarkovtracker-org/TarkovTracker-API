const sizes = [10, 25, 50, 100];
export function count(receipt, status) {
  return ['fixed', 'sliding'].reduce((total, type) => total + (receipt.counts[type + ':' + status] ?? 0), 0);
}
function sameCounts(left, right) {
  return [...new Set([...Object.keys(left), ...Object.keys(right)])]
    .every(key => (left[key] ?? 0) === (right[key] ?? 0));
}
function valid(receipt, mode, limit, version, partial = false) {
  if (!receipt || receipt.version !== version || receipt.mode !== mode || receipt.cleanupFailed ||
      !Number.isInteger(receipt.listed) || receipt.listed < 0 || receipt.listed > limit ||
      !Number.isInteger(receipt.candidates) || receipt.candidates < 0 ||
      receipt.candidates > receipt.listed || !Number.isSafeInteger(receipt.processed) ||
      receipt.processed < 0 || !receipt.counts || typeof receipt.counts !== 'object' ||
      Array.isArray(receipt.counts)) return false;
  const errors = receipt.counts.error ?? 0;
  if (partial ? !(Number.isSafeInteger(errors) && errors > 0 &&
      receipt.processed + errors <= receipt.candidates) : receipt.processed !== receipt.candidates) return false;
  if (receipt.nextCursor !== null && (typeof receipt.nextCursor !== 'string' ||
      !receipt.nextCursor.length || receipt.nextCursor.length > 4096 ||
      /[\r\n\x00]/.test(receipt.nextCursor))) return false;
  const entries = Object.entries(receipt.counts);
  return entries.every(([key, value]) => {
    if (key === 'error') return partial;
    const [type, state] = key.split(':');
    return /^(fixed|sliding|unknown):(empty|unknown|extra-storage|active|eligible|deleted)$/.test(key) &&
      Number.isSafeInteger(value) && value >= 0 &&
      (state !== 'deleted' || (mode === 'apply' && type !== 'unknown')) &&
      (state !== 'eligible' || (mode === 'dry-run' && type !== 'unknown'));
  }) && entries.reduce((sum, [, value]) => sum + value, 0) === receipt.processed + errors;
}
function checkedApply(job, partial = false, expiredActive = false) {
  const { dry, apply, limit, version } = job;
  if (!valid(dry, 'dry-run', limit, version) || !valid(apply, 'apply', limit, version, partial) ||
      apply.listed !== dry.listed || apply.candidates !== dry.candidates || apply.nextCursor !== dry.nextCursor ||
      ['fixed', 'sliding'].some(type =>
        (apply.counts[type + ':deleted'] ?? 0) > (dry.counts[type + ':eligible'] ?? 0) +
          (expiredActive ? dry.counts[type + ':active'] ?? 0 : 0))) {
    throw new Error('The apply receipt did not match the reviewed page');
  }
}
async function reconcileExpired(state, io) {
  const { dry, limit, version } = state.pending;
  const apply = io.findPendingReceipt?.(state);
  const expected = { ...dry.counts };
  for (const type of ['fixed', 'sliding']) {
    const [active, eligible, deleted] = ['active', 'eligible', 'deleted'].map(key => type + ':' + key);
    const expired = (apply?.counts?.[deleted] ?? 0) - (expected[eligible] ?? 0);
    if (expired < 0 || expired > (expected[active] ?? 0)) throw new Error('The apply receipt did not match the reviewed page');
    expected[active] = (expected[active] ?? 0) - expired;
    expected[deleted] = (expected[eligible] ?? 0) + expired;
    delete expected[eligible];
  }
  if (!valid(dry, 'dry-run', limit, version) || !valid(apply, 'apply', limit, version) ||
      apply.listed !== dry.listed || apply.nextCursor !== dry.nextCursor || apply.processed !== dry.processed ||
      !sameCounts(expected, apply.counts)) {
    throw new Error('The apply receipt did not match the reviewed page');
  }
  await io.verifyIdentity();
  const fresh = await io.maintain({ mode: 'dry-run', cursor: state.cursor, limit });
  io.record({ event: 'reconcile-expired-dry-run', page: state.pages + 1, cursor: state.cursor, limit, result: fresh });
  if (!fresh.ok || !valid(fresh.receipt, 'dry-run', limit, version) ||
      fresh.receipt.listed !== dry.listed || fresh.receipt.nextCursor !== dry.nextCursor) {
    throw new Error('The apply receipt did not match the reviewed page');
  }
  const removed = dry.processed - fresh.receipt.processed;
  const deleted = count(apply, 'deleted');
  const retained = { ...apply.counts };
  delete retained['fixed:deleted'];
  delete retained['sliding:deleted'];
  retained['unknown:empty'] = (retained['unknown:empty'] ?? 0) + deleted - removed;
  if (removed < 0 || removed > deleted || !sameCounts(retained, fresh.receipt.counts)) {
    throw new Error('The apply receipt did not match the reviewed page');
  }
  return commitPage(state, dry, apply, io.now(), io);
}
async function reconcilePartial(state, io) {
  const apply = io.findPendingReceipt?.(state);
  if (!apply) throw new Error('An apply outcome is uncertain. Review the current page before restarting.');
  const { dry, limit, version } = state.pending;
  const expiry = ['fixed', 'sliding'].some(type => (apply.counts?.[type + ':deleted'] ?? 0) >
    (dry.counts[type + ':eligible'] ?? 0));
  checkedApply({ ...state.pending, apply }, true, expiry);
  if (expiry) {
    await io.verifyIdentity();
    const result = await io.maintain({ mode: 'dry-run', cursor: state.cursor, limit });
    io.record({ event: 'reconcile-expired-dry-run', page: state.pages + 1, cursor: state.cursor, limit, result });
    if (!result.ok || !valid(result.receipt, 'dry-run', limit, version) ||
        result.receipt.listed !== dry.listed || result.receipt.nextCursor !== dry.nextCursor) {
      throw new Error('The apply receipt did not match the reviewed page');
    }
  }
  const health = await io.verify(io.now());
  io.record({ event: 'reconciled-partial', page: state.pages + 1, dry: state.pending.dry, apply, health });
  const updated = { ...state, deleted: state.deleted + count(apply, 'deleted'), pending: null,
    pagesVersion: health.pagesVersion ?? state.pagesVersion, steady: 0 };
  io.save(updated);
  return updated;
}
async function commitPage(state, dry, apply, at, io) {
  const next = dry.nextCursor;
  const health = await io.verify(at);
  io.record({ event: 'verified', page: state.pages + 1, dry, apply, health });
  const updated = {
    ...state,
    pages: state.pages + 1,
    listed: state.listed + dry.listed,
    processed: state.processed + (apply ?? dry).processed,
    deleted: state.deleted + (apply ? count(apply, 'deleted') : 0),
    cursor: next,
    pagesVersion: health.pagesVersion ?? state.pagesVersion,
    done: next === null,
    pending: null,
    steady: state.steady + 1,
  };
  if (updated.steady >= 5 && updated.limit < 100) {
    updated.limit = sizes[sizes.indexOf(updated.limit) + 1];
    updated.steady = 0;
  }
  io.save(updated);
  return updated;
}
export async function runWave(state, io, maxPages) {
  if (!Number.isInteger(maxPages) || maxPages < 1 || maxPages > 60 ||
      !sizes.includes(state.limit) || !Number.isInteger(state.steady) || state.steady < 0 ||
      typeof state.done !== 'boolean') throw new Error('Invalid bounded wave');
  if (state.done) return state;
  const initialPages = state.pages;
  if (state.pending) {
    if (state.pending.cursor !== state.cursor) throw new Error('Pending page does not match the checkpoint');
    if (state.pending.apply) {
      checkedApply(state.pending);
      state = await commitPage(state, state.pending.dry, state.pending.apply, state.pending.completedAt, io);
    } else if (io.recoverExpired) {
      state = await reconcileExpired(state, io);
    } else {
      state = await reconcilePartial(state, io);
    }
  }
  for (let page = 0; page < maxPages && state.pages - initialPages < maxPages && !state.done; page++) {
    if (io.shouldStop()) break;
    await io.verifyIdentity();
    const input = state.cursor;
    let dry;
    for (let attempt = 0; attempt < sizes.length; attempt++) {
      const result = await io.maintain({ mode: 'dry-run', cursor: input, limit: state.limit });
      io.record({ event: 'dry-run', page: state.pages + 1, cursor: input, limit: state.limit, result });
      if (result.ok && valid(result.receipt, 'dry-run', state.limit, state.version)) {
        dry = result.receipt;
        break;
      }
      await io.verifyIdentity();
      if (state.limit === 10) throw new Error('The smallest dry-run batch did not return a verified receipt');
      state = { ...state, limit: sizes[sizes.indexOf(state.limit) - 1], steady: 0 };
      io.save(state);
      if (io.shouldStop()) return state;
    }
    if (!dry) throw new Error('No valid dry-run receipt');
    if (dry.nextCursor !== null && (dry.nextCursor === input || state.recentCursors.includes(dry.nextCursor))) {
      throw new Error('Inventory cursor did not advance');
    }
    state = { ...state, recentCursors: [...state.recentCursors.slice(-7), input].filter(Boolean) };
    if (!count(dry, 'eligible')) {
      state = await commitPage(state, dry, null, io.now(), io);
      continue;
    }
    if (io.shouldStop()) break;
    await io.verifyIdentity();
    const at = io.now();
    const pending = { cursor: input, version: state.version, limit: state.limit, at, dry, apply: null };
    io.save({ ...state, pending });
    const result = await io.maintain({ mode: 'apply', cursor: input, limit: state.limit });
    io.record({ event: 'apply', page: state.pages + 1, cursor: input, limit: state.limit, result });
    if (!result.ok) throw new Error('Apply exited unsuccessfully. Its outcome requires review.');
    const completed = { ...pending, apply: result.receipt, completedAt: io.now() };
    checkedApply(completed);
    state = { ...state, pending: completed };
    io.save(state);
    state = await commitPage(state, dry, completed.apply, completed.completedAt, io);
  }
  return state;
}
