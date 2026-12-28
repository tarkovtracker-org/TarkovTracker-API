import { isKnownTier, type ApiTier } from '../limits';
import type { ApiToken, Env } from '../types';
import {
  fetchSupabase,
  fetchSupabaseJson,
  readSupabaseErrorCode,
  requireSupabaseOk,
} from './supabase';
type TokenRow = Required<Omit<ApiToken, 'token_hash' | 'token_value'>>;
export type TokenLookup = { row: TokenRow; tier: ApiTier | undefined };
const select =
  'token_id,user_id,permissions,game_mode,is_active,usage_count,last_used_at,created_at,expires_at,note';
const rpcFieldCount = select.split(',').length + 1;
const nullableText = (value: unknown) => value === null || typeof value === 'string';
export function isAuthResult(value: unknown): value is TokenRow & { tier: ApiTier } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  return (
    Object.keys(row).length === rpcFieldCount &&
    typeof row.token_id === 'string' && row.token_id.length > 0 &&
    typeof row.user_id === 'string' && row.user_id.length > 0 &&
    Array.isArray(row.permissions) && row.permissions.every((p) => typeof p === 'string') &&
    (row.game_mode === 'pvp' || row.game_mode === 'pve' || row.game_mode === 'seasonal') &&
    typeof row.is_active === 'boolean' &&
    Number.isFinite(row.usage_count) &&
    nullableText(row.last_used_at) && nullableText(row.created_at) && nullableText(row.note) &&
    (row.expires_at === null ||
      (typeof row.expires_at === 'string' && Number.isFinite(Date.parse(row.expires_at)))) &&
    typeof row.tier === 'string' && isKnownTier(row.tier)
  );
}
/** Always re-read the token. Only a confirmed missing RPC permits separate legacy reads. */
export async function lookupApiToken(env: Env, tokenHash: string): Promise<TokenLookup | null> {
  const message = 'Token validation failed';
  const response = await fetchSupabase(env, `/rest/v1/rpc/authenticate_api_token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ p_token_hash: tokenHash }),
  });
  if (
    (response.status === 400 || response.status === 404) &&
    (await readSupabaseErrorCode(response)) === 'PGRST202'
  ) {
    const tokens = await fetchSupabaseJson<TokenRow[]>(
      env,
      `/rest/v1/api_tokens?token_hash=eq.${tokenHash}&select=${select}&limit=1`,
      message
    );
    return tokens.length ? { row: tokens[0], tier: undefined } : null;
  }
  await requireSupabaseOk(response, message);
  const result = await response.json<unknown>();
  if (result === null) return null;
  if (!isAuthResult(result)) throw new Error(message);
  const { tier, ...row } = result;
  return { row, tier };
}
