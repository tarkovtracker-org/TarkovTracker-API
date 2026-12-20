import type { Env, GameMode } from '../types';
import { fetchSupabase } from './supabase';
// Never reuse a preference-bearing map body across an RPC downgrade.
export function legacyProgress(
  env: Env,
  userId: string,
  mode: GameMode,
  season: number,
  known?: { revision: string; gameEdition: number }
): Promise<Response> {
  return fetchSupabase(env, `/rest/v1/rpc/read_api_progress`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      p_user_id: userId,
      p_game_mode: mode,
      p_season_number: season,
      p_known_revision: known?.revision ?? null,
      p_known_game_edition: known?.gameEdition ?? null,
    }),
  });
}
