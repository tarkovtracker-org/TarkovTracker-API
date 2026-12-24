import type { QuotaDecision } from '../authentication';
import type { Env } from '../types';
import { clientLabel, recordRequestActivity, type ActivityEndpoint } from './request-activity';
import {
  discardSupabaseBody,
  fetchSupabase,
  readSupabaseErrorCode,
  supabaseFailureReason,
} from './supabase';
import { updateTokenUsage } from './token-usage';
import { recordUsage } from './usage';
type Activity = { endpoint: ActivityEndpoint; decision: QuotaDecision };
export async function recordAccounting(
  env: Env,
  identity: { userId: string; tokenId: string },
  activity: Activity | undefined,
  status: number,
  userAgent: string,
  rawToken: string,
  requestOrigin?: string
): Promise<void> {
  const decision = activity?.decision;
  const throttled = decision?.outcome === 'throttled';
  try {
    const response = await fetchSupabase(env, `/rest/v1/rpc/record_api_gateway_accounting`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Prefer: 'return=minimal' },
      signal: AbortSignal.timeout(3000),
      body: JSON.stringify({
        p_user_id: identity.userId,
        p_token_id: identity.tokenId,
        ...(decision && {
          p_tier: decision.tier,
          p_reads: Number(decision.kind === 'read' && !throttled),
          p_writes: Number(decision.kind === 'write' && !throttled),
          p_throttled: Number(throttled),
          p_user_agent: userAgent,
          p_occurred_at: decision.at,
          p_endpoint: activity.endpoint,
          p_client: clientLabel(userAgent, rawToken, requestOrigin),
          p_status: status,
          p_kind: decision.kind,
          p_outcome: decision.outcome,
          p_limit: decision.limit,
          p_remaining: decision.remaining,
          p_reset_at_ms: decision.resetAt,
        }),
      }),
    });
    // Only a pre-dispatch signature miss proves that no accounting was committed.
    if (
      (response.status === 400 || response.status === 404) &&
      (await readSupabaseErrorCode(response)) === 'PGRST202'
    ) {
      const writes = [updateTokenUsage(env, identity.tokenId)];
      if (activity && decision) {
        writes.push(
          recordUsage(env, {
            ...identity,
            kind: decision.kind,
            tier: decision.tier,
            throttled,
            userAgent,
          }),
          recordRequestActivity(env, activity, status, userAgent, rawToken, requestOrigin)
        );
      }
      await Promise.all(writes);
      return;
    }
    await discardSupabaseBody(response);
    if (!response.ok) console.warn('gateway_accounting_failed', { status: response.status });
  } catch (error) {
    console.warn('gateway_accounting_unavailable', { reason: supabaseFailureReason(error) });
  }
}
