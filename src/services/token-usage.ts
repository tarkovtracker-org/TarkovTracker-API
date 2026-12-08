import { logger } from '../utils/logger';
import type { Env } from '../types';
import { discardSupabaseBody, fetchSupabase, readSupabaseErrorCode, type SupabasePath } from './supabase';
const REQUEST_TIMEOUT_MS = 3000;
type Outcome = {
  outcome:
    | 'ok'
    | 'missing_rpc'
    | 'transient'
    | 'authorization'
    | 'malformed'
    | 'http_error'
    | 'network_error'
    | 'timeout';
  status?: number;
};
function classifyStatus(status: number): Outcome['outcome'] {
  if ([401, 403].includes(status)) return 'authorization';
  if (status === 429 || status >= 500) return 'transient';
  return 'http_error';
}
async function classifyResponse(response: Response, increment: boolean): Promise<Outcome> {
  if (increment && response.status === 404) {
    const code = await readSupabaseErrorCode(response);
    return { outcome: missingRpcOutcome(code), status: 404 };
  }
  await discardSupabaseBody(response);
  return { outcome: response.ok ? 'ok' : classifyStatus(response.status), status: response.status };
}
function missingRpcOutcome(code: unknown): Outcome['outcome'] {
  if (code === 'PGRST202') return 'missing_rpc';
  return typeof code === 'string' ? 'http_error' : 'malformed';
}
async function requestOutcome(
  env: Env,
  path: SupabasePath,
  init: RequestInit,
  increment: boolean
): Promise<Outcome> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetchSupabase(env, path, { ...init, signal: controller.signal });
    return await classifyResponse(response, increment);
  } catch {
    return { outcome: controller.signal.aborted ? 'timeout' : 'network_error' };
  } finally {
    clearTimeout(timeout);
  }
}
/** Best effort, one increment attempt. An ambiguous write is never retried. */
export async function updateTokenUsage(env: Env, tokenId: string): Promise<void> {
  const headers = {
    'Content-Type': 'application/json',
    Prefer: 'return=minimal',
  };
  const result = await requestOutcome(
    env,
    `/rest/v1/rpc/increment_token_usage`,
    {
      method: 'POST',
      headers,
      body: JSON.stringify({ p_token_id: tokenId }),
    },
    true
  );
  if (result.outcome === 'ok') return;
  logger.warn('token_usage_outcome', { operation: 'increment', ...result });
  if (result.outcome !== 'missing_rpc') return;
  // Compatibility only: this does not recover the lost lifetime increment.
  const fallback = await requestOutcome(
    env,
    `/rest/v1/api_tokens?token_id=eq.${tokenId}`,
    {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ last_used_at: new Date().toISOString() }),
    },
    false
  );
  logger.warn('token_usage_outcome', {
    operation: 'timestamp_fallback',
    ...fallback,
    outcome: fallback.outcome === 'ok' ? 'timestamp_only' : fallback.outcome,
  });
}
