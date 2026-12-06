import type { Env, GameMode, UserProgressData } from '../types';
import { fetchSupabaseJson } from './supabase';
type KnownProgress = { revision: string; gameEdition: number };
type ProgressSnapshot = {
  revision: string | null;
  game_edition: number;
  unchanged: boolean;
  progress_data: UserProgressData | null;
};
type RpcProgressSnapshot = Omit<ProgressSnapshot, 'game_edition'> & { game_edition: unknown };
export async function readApiProgress(
  env: Env,
  userId: string,
  gameMode: GameMode,
  seasonNumber: number,
  known?: KnownProgress
): Promise<ProgressSnapshot> {
  const snapshot = await fetchSupabaseJson<RpcProgressSnapshot>(
    env,
    `/rest/v1/rpc/read_api_progress`,
    'Failed to fetch user progress',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        p_user_id: userId,
        p_game_mode: gameMode,
        p_season_number: seasonNumber,
        p_known_revision: known?.revision ?? null,
        p_known_game_edition: known?.gameEdition ?? null,
      }),
    }
  );
  if (typeof snapshot.unchanged !== 'boolean') throw new Error('Invalid progress snapshot');
  const gameEdition = snapshot.game_edition === null ? 1 : snapshot.game_edition;
  if (typeof gameEdition !== 'number' || !Number.isInteger(gameEdition) || gameEdition < 1) {
    throw new Error('Invalid game edition in progress snapshot');
  }
  if (
    snapshot.unchanged &&
    (!known || snapshot.revision !== known.revision || gameEdition !== known.gameEdition)
  ) {
    throw new Error('Unexpected unchanged progress snapshot');
  }
  return { ...snapshot, game_edition: gameEdition };
}
