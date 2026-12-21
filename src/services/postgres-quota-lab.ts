import { DAILY_WINDOW_SEC } from '../limits';
import { normalizeLimiterPayload, unavailableRateLimit } from '../rateLimiter';
import type { RateLimitResult } from '../rateLimiter';
import type { Env } from '../types';
import { discardSupabaseBody, fetchSupabase } from './supabase';
type QuotaKind = 'read' | 'write';
const UTC_DAY_MS = DAILY_WINDOW_SEC * 1000;
const POSTGRES_QUOTA_TIMEOUT_MS = 3000;
const POSTGRES_QUOTA_HOST = 'quota-lab.invalid';
export function usesPostgresQuotaLab(env: Env): boolean {
  // Both sentinels are supplied by disposable tests only. Neither is a deploy instruction.
  return env.API_HOST === POSTGRES_QUOTA_HOST && env.DAILY_QUOTA_BACKEND === 'postgres';
}
function parseQuotaRow(value: unknown, limit: number): RateLimitResult | null {
  if (!Array.isArray(value) || value.length !== 1) return null;
  const row: unknown = value[0];
  if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
  const { allowed, remaining, reset_at } = row as Record<string, unknown>;
  if (typeof reset_at !== 'string' || !/(?:Z|[+-]\d{2}:\d{2})$/.test(reset_at)) return null;
  const resetAt = Date.parse(reset_at);
  if (!Number.isFinite(resetAt) || resetAt % UTC_DAY_MS !== 0) return null;
  return normalizeLimiterPayload({ allowed, remaining, resetAt }, limit, DAILY_WINDOW_SEC, 'utc-day');
}
export async function consumePostgresDailyQuota(
  env: Env,
  userId: string,
  kind: QuotaKind,
  limit: number
): Promise<RateLimitResult> {
  const signal = AbortSignal.timeout(POSTGRES_QUOTA_TIMEOUT_MS);
  // A lost response can follow a successful commit. Never retry or fall back
  // to another counter in the same request.
  try {
    const response = await fetchSupabase(env, `/rest/v1/rpc/consume_api_daily_quota`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ p_user_id: userId, p_kind: kind, p_limit: limit }),
      signal,
    });
    if (!response.ok) {
      await discardSupabaseBody(response);
      return unavailableRateLimit('http_status');
    }
    const payload: unknown = await response.json();
    return parseQuotaRow(payload, limit) ?? unavailableRateLimit('bad_json');
  } catch (error) {
    if (signal.aborted) return unavailableRateLimit('timeout');
    return unavailableRateLimit(error instanceof SyntaxError ? 'bad_json' : 'fetch_error');
  }
}
