import type { Env, GameMode, UserProgressModeRow } from '../types';
import { fetchSupabase, readSupabaseErrorCode, requireSupabaseOk } from './supabase';
type TeamSnapshot = {
  revision: string;
  members: (UserProgressModeRow & { game_edition: number; fallback_display_name: string | null })[];
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
function isTeamSnapshot(value: unknown, self: string): value is TeamSnapshot {
  if (
    !isRecord(value) ||
    typeof value.revision !== 'string' ||
    !/^[0-9a-f]{32}$/i.test(value.revision) ||
    !Array.isArray(value.members)
  ) return false;
  let previous = '';
  let includesSelf = false;
  for (const member of value.members) {
    if (
      !isRecord(member) ||
      typeof member.user_id !== 'string' ||
      !UUID.test(member.user_id) ||
      member.user_id <= previous ||
      typeof member.game_edition !== 'number' ||
      !Number.isSafeInteger(member.game_edition) ||
      member.game_edition < 1 ||
      (member.progress_data !== null && !isRecord(member.progress_data)) ||
      (member.fallback_display_name !== null && typeof member.fallback_display_name !== 'string')
    ) return false;
    previous = member.user_id;
    if (member.user_id === self) includesSelf = true;
  }
  return includesSelf;
}
/** Only a missing RPC during a staggered rollout permits the legacy reads. */
export async function readApiTeamProgress(
  env: Env,
  userId: string,
  gameMode: GameMode
): Promise<TeamSnapshot | null> {
  const response = await fetchSupabase(env, `/rest/v1/rpc/read_api_team_progress`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ p_user_id: userId, p_game_mode: gameMode }),
  });
  if (
    (response.status === 400 || response.status === 404) &&
    (await readSupabaseErrorCode(response)) === 'PGRST202'
  ) return null;
  await requireSupabaseOk(response, 'Failed to fetch team progress');
  const snapshot = await response.json<unknown>().catch(() => null);
  if (!isTeamSnapshot(snapshot, userId)) throw new Error('Invalid team progress snapshot');
  return snapshot;
}
