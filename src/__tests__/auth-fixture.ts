import type { ApiToken } from '../types';
export const tokenRow = {
  token_id: 'token-1',
  user_id: 'user-1',
  permissions: ['GP'],
  game_mode: 'pvp',
  note: 'test',
  is_active: true,
  usage_count: 0,
  last_used_at: null,
  created_at: null,
  expires_at: null,
} satisfies Required<Omit<ApiToken, 'token_hash' | 'token_value'>>;
export const authResult = { ...tokenRow, tier: 'free' };
/** What authenticate_api_token_v2 adds: the account's admitted requests in the current UTC day. */
export const usageToday = (daily_reads = 0, daily_writes = 0) => ({
  usage_day: new Date(Date.now()).toISOString().slice(0, 10),
  daily_reads,
  daily_writes,
});
