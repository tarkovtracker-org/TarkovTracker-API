import { isSeasonNumber } from '@tarkovtracker/progress-contracts/seasonNumber';
import { fetchSupabaseJson } from '../services/supabase';
import type { Env, GameMode } from '@/types';
// Resolved fresh from the database on every seasonal request. Caching the value risks returning a
// stale season during the rollover window while the write path (merge_progress_data) resolves the
// current season server-side, which would read and write progress under disagreeing seasons.
const getActiveSeasonNumber = async (env: Env): Promise<number> => {
  const value = await fetchSupabaseJson<unknown>(
    env,
    `/rest/v1/rpc/get_active_season_number`,
    'Failed to fetch active season',
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }
  );
  if (!isSeasonNumber(value)) throw new Error('Invalid active season');
  return value;
};
export const getGameModeSeasonNumber = async (env: Env, gameMode: GameMode): Promise<number> =>
  gameMode === 'seasonal' ? getActiveSeasonNumber(env) : 0;
