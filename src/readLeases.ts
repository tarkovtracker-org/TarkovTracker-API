import { DAILY_WINDOW_SEC } from './limits';
import { canReserveDailyReads, rateLimit } from './rateLimiter';
import type { RateLimitResult } from './rateLimiter';
import type { Env } from './types';
const TTL = 60_000;
const capacity = 1000;
type Lease = {
  limit: number;
  resetAt: number;
  leaseRemaining: number;
  baseRemaining: number;
  expiresAt: number;
  lastSeenAt: number;
  mode: 'shadow' | 'enforce';
};
const leases = new Map<string, Lease>();
const renewing = new Set<string>();
export function clearReadLeases(): void {
  leases.clear();
}
function size(gap: number, remaining: number): number {
  if (gap >= TTL || remaining <= 50) return 1;
  return Math.max(1, Math.min(10, Math.floor(TTL / Math.max(100, gap)), Math.floor(remaining / 10)));
}
function remember(key: string, lease: Lease): number {
  leases.delete(key);
  leases.set(key, lease);
  if (leases.size <= capacity) return 0;
  const oldest = leases.keys().next().value!;
  const evicted = leases.get(oldest)!;
  leases.delete(oldest);
  return evicted.resetAt > Date.now() ? evicted.leaseRemaining : 0;
}
function observe(gap: number, hit: boolean, returned: number, lost: number, cost: number): void {
  console.log('daily_read_lease_shadow', {
    would_serve_from_lease: hit,
    would_return_on_renewal: returned,
    would_lose_on_eviction_estimate: lost,
    observed_gap_ms: !Number.isFinite(gap)
      ? 'first'
      : gap < 1000
        ? '<1000'
        : gap < 6000
          ? '<6000'
          : gap < TTL
            ? '<60000'
            : '>=60000',
    lease_size: cost,
  });
}
export async function readQuota(env: Env, key: string, limit: number): Promise<RateLimitResult> {
  const mode = env.DAILY_READ_LEASE_MODE;
  const single = () => rateLimit(env, key, limit, DAILY_WINDOW_SEC, { anchor: 'utc-day' });
  if (mode !== 'shadow' && mode !== 'enforce') return single();
  // Never share another request's I/O or reconcile the same lease concurrently.
  if (renewing.has(key) || renewing.size >= capacity) return single();
  const now = Date.now();
  const entry = leases.get(key);
  const prior = entry?.mode === mode && entry.resetAt > now ? entry : undefined;
  const gap = prior ? now - prior.lastSeenAt : Infinity;
  if (prior && prior.limit === limit && now < prior.expiresAt && prior.leaseRemaining > 0) {
    prior.lastSeenAt = now;
    prior.leaseRemaining--;
    remember(key, prior);
    if (mode === 'shadow') {
      observe(gap, true, 0, 0, 0);
      return single();
    }
    return {
      allowed: true,
      limit,
      remaining: prior.baseRemaining + prior.leaseRemaining,
      resetAt: prior.resetAt,
    };
  }
  leases.delete(key);
  const unused = prior?.leaseRemaining ?? 0;
  // The DO may already be in tomorrow's window during tolerated UTC clock skew.
  const cost =
    prior && prior.limit === limit && canReserveDailyReads(now, prior.resetAt)
      ? size(gap, prior.baseRemaining + unused)
      : 1;
  renewing.add(key);
  try {
    const result =
      mode === 'shadow'
        ? await single()
        : await rateLimit(env, key, limit, DAILY_WINDOW_SEC, {
            anchor: 'utc-day',
            cost,
            ...(unused > 0 && { returnUnused: unused, returnResetAt: prior!.resetAt }),
          });
    if (
      !result.allowed ||
      result.remaining === undefined ||
      !result.resetAt ||
      !canReserveDailyReads(Date.now(), result.resetAt)
    )
      return result;
    // An older DO only consumed one. Never infer a multi-unit grant from its response.
    const granted = mode === 'shadow' ? Math.min(cost, result.remaining + 1) : (result.granted ?? 1);
    const leaseRemaining = granted - 1;
    const lost = remember(key, {
      mode,
      limit,
      resetAt: result.resetAt,
      leaseRemaining,
      baseRemaining: mode === 'shadow' ? result.remaining - leaseRemaining : result.remaining,
      expiresAt: Math.min(result.resetAt, now + TTL),
      lastSeenAt: now,
    });
    if (mode === 'shadow') {
      observe(gap, false, unused, lost, granted);
      return result;
    }
    return { ...result, remaining: result.remaining + leaseRemaining };
  } finally {
    renewing.delete(key);
  }
}
