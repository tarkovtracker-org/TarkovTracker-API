import type { Env } from '../types';
import { isAuthResult, lookupApiToken, type TokenLookup } from './api-token';
import { fetchSupabase, readSupabaseErrorCode, requireSupabaseOk } from './supabase';
const DAY_MS = 86400000;
/** The account's admitted requests in the current UTC day, as already kept by gateway accounting. */
export type DailyUsage = { reads: number; writes: number; resetAt: number };
const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;
function parseUsage(day: unknown, reads: unknown, writes: unknown): DailyUsage | null {
  if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const start = Date.parse(day);
  if (!Number.isFinite(start) || !isCount(reads) || !isCount(writes)) return null;
  return { reads, writes, resetAt: start + DAY_MS };
}
/** Only a confirmed missing v2 RPC permits the v1 lookup, whose quota is kept by the Durable Object. */
export async function lookupApiTokenWithUsage(
  env: Env,
  tokenHash: string
): Promise<(TokenLookup & { usage?: DailyUsage }) | null> {
  const message = 'Token validation failed';
  const response = await fetchSupabase(env, `/rest/v1/rpc/authenticate_api_token_v2`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ p_token_hash: tokenHash }),
  });
  if (
    (response.status === 400 || response.status === 404) &&
    (await readSupabaseErrorCode(response)) === 'PGRST202'
  ) {
    return lookupApiToken(env, tokenHash);
  }
  await requireSupabaseOk(response, message);
  const result = await response.json<unknown>();
  if (result === null) return null;
  if (typeof result !== 'object') throw new Error(message);
  const { usage_day, daily_reads, daily_writes, ...auth } = result as Record<string, unknown>;
  const usage = parseUsage(usage_day, daily_reads, daily_writes);
  if (!usage || !isAuthResult(auth)) throw new Error(message);
  const { tier, ...row } = auth;
  return { row, tier, usage };
}
