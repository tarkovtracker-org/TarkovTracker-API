import type { ApiTier } from '../limits';
import type { Env } from '../types';
import { discardSupabaseBody, fetchSupabase, supabaseFailureReason } from './supabase';
const USAGE_RPC_TIMEOUT_MS = 3000;
export interface UsageRecord {
  userId: string;
  tokenId: string;
  tier: ApiTier;
  kind: 'read' | 'write';
  throttled: boolean;
  userAgent: string | null;
}
/**
 * Record one API request into public.api_usage_daily via the atomic
 * record_api_usage RPC. Best-effort: failures are logged, never surfaced.
 */
export async function recordUsage(env: Env, record: UsageRecord): Promise<void> {
  const basePayload = {
    p_user_id: record.userId,
    p_token_id: record.tokenId,
    p_tier: record.tier,
    p_reads: record.kind === 'read' && !record.throttled ? 1 : 0,
    p_writes: record.kind === 'write' && !record.throttled ? 1 : 0,
    p_throttled: record.throttled ? 1 : 0,
  };
  const postUsage = (payload: Record<string, unknown>): Promise<Response> =>
    fetchSupabase(env, `/rest/v1/rpc/record_api_usage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(USAGE_RPC_TIMEOUT_MS),
      body: JSON.stringify(payload),
    });
  try {
    let response = await postUsage({ ...basePayload, p_user_agent: record.userAgent });
    // During a staggered deploy, PostgREST can still expose the previous
    // six-argument RPC signature. Retry that exact signature so accounting is
    // preserved until the database migration reaches the environment.
    if (!response.ok && (response.status === 404 || response.status === 400)) {
      const error = await response.json<{ code?: unknown }>().catch(() => null);
      if (error?.code === 'PGRST202') {
        response = await postUsage(basePayload);
      }
    }
    await discardSupabaseBody(response);
    if (!response.ok) {
      console.warn('recordUsage failed', { status: response.status });
    }
  } catch (error) {
    console.warn('recordUsage unavailable', { reason: supabaseFailureReason(error) });
  }
}
