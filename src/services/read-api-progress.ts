import type { Env, GameMode, UserProgressData } from '../types';
type KnownProgress = { revision: string; gameEdition: number };
type ProgressSnapshot = {
  revision: string | null;
  game_edition: number;
  unchanged: boolean;
  progress_data: UserProgressData | null;
};
export async function readApiProgress(
  env: Env,
  userId: string,
  gameMode: GameMode,
  seasonNumber: number,
  known?: KnownProgress
): Promise<ProgressSnapshot> {
  const response = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/read_api_progress`, {
    method: 'POST',
    redirect: 'manual',
    headers: {
      Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
      apikey: env.SUPABASE_SERVICE_ROLE_KEY,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      p_user_id: userId,
      p_game_mode: gameMode,
      p_season_number: seasonNumber,
      p_known_revision: known?.revision ?? null,
      p_known_game_edition: known?.gameEdition ?? null,
    }),
  });
  if (!response.ok) throw new Error('Failed to fetch user progress');
  const snapshot = await response.json<Omit<ProgressSnapshot, 'game_edition'> & {
    game_edition: unknown;
  }>();
  if (typeof snapshot.unchanged !== 'boolean') throw new Error('Invalid progress snapshot');
  const gameEdition = snapshot.game_edition === null ? 1 : snapshot.game_edition;
  if (typeof gameEdition !== 'number' || !Number.isInteger(gameEdition) || gameEdition < 1) {
    throw new Error('Invalid game edition in progress snapshot');
  }
  if (
    snapshot.unchanged &&
    (!known || snapshot.revision !== known.revision || snapshot.game_edition !== known.gameEdition)
  ) {
    throw new Error('Unexpected unchanged progress snapshot');
  }
  return { ...snapshot, game_edition: gameEdition };
}
