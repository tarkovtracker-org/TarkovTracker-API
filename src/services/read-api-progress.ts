import type { Env, GameMode, UserProgressData } from '../types';
import { fetchSupabase, readSupabaseErrorCode, requireSupabaseOk } from './supabase';
import { legacyProgress } from './legacy-progress';
type KnownProgress = { revision: string; gameEdition: number; requireTraderLevels?: boolean };
type ProgressSnapshot = {
  sourceText: string;
  tasks_require_trader_levels?: boolean;
  revision: string | null;
  game_edition: number;
  unchanged: boolean;
  progress_data: UserProgressData | null;
};
type RpcProgressSnapshot = Omit<ProgressSnapshot, 'game_edition' | 'sourceText'> & {
  game_edition: unknown;
};
export async function readApiProgress(
  env: Env,
  userId: string,
  gameMode: GameMode,
  seasonNumber: number,
  known?: KnownProgress
): Promise<ProgressSnapshot> {
  const message = 'Failed to fetch user progress';
  let response = await fetchSupabase(env, `/rest/v1/rpc/read_api_progress_v2`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      p_user_id: userId,
      p_game_mode: gameMode,
      p_season_number: seasonNumber,
      p_known_revision: known?.revision ?? null,
      p_known_game_edition: known?.gameEdition ?? null,
      p_known_require_trader_levels: known?.requireTraderLevels ?? null,
    }),
  });
  const legacy =
    (response.status === 400 || response.status === 404) &&
    (await readSupabaseErrorCode(response)) === 'PGRST202';
  if (legacy) {
    if (known?.requireTraderLevels !== undefined) known = undefined;
    response = await legacyProgress(env, userId, gameMode, seasonNumber, known);
  }
  const sourceText = await (await requireSupabaseOk(response, message)).text();
  let snapshot: RpcProgressSnapshot;
  try {
    snapshot = JSON.parse(sourceText) as RpcProgressSnapshot;
  } catch {
    throw new Error(message);
  }
  if (typeof snapshot.unchanged !== 'boolean') throw new Error('Invalid progress snapshot');
  const gameEdition = snapshot.game_edition === null ? 1 : snapshot.game_edition;
  if (typeof gameEdition !== 'number' || !Number.isInteger(gameEdition) || gameEdition < 1) {
    throw new Error('Invalid game edition in progress snapshot');
  }
  const preference = legacy ? undefined : snapshot.tasks_require_trader_levels;
  if (!legacy && typeof preference !== 'boolean') throw new Error('Invalid trader preference');
  if (
    snapshot.unchanged &&
    (!known ||
      snapshot.revision !== known.revision ||
      gameEdition !== known.gameEdition ||
      preference !== known.requireTraderLevels)
  ) {
    throw new Error('Unexpected unchanged progress snapshot');
  }
  return {
    ...snapshot,
    sourceText,
    game_edition: gameEdition,
    tasks_require_trader_levels: preference,
  };
}
