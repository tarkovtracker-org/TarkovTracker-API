import { hasMaterializedProgress } from '@tarkovtracker/progress-contracts/modeProgress';
import { reconcileTaskIdentities } from '@tarkovtracker/progress-contracts/taskIdAliases';
import { etagMatches, prepareReadRepresentation } from '../responses';
import type { ReadRepresentation, UnchangedRead } from '../responses';
import { readApiTeamProgress } from '../services/read-api-team-progress';
import { fetchSupabaseJson } from '../services/supabase';
import { getTasks, getHideoutStations } from '../services/tarkov';
import { getTaskIdAliases } from '../services/task-id-aliases';
import type { Env, ApiToken, GameMode, UserProgressModeRow, ProgressResponseData } from '../types';
import { getGameModeSeasonNumber } from '../utils/gameMode';
import { createMemoryCache } from '../utils/memory-cache';
import { extractGameModeData, transformProgress } from '../utils/transform';
import { getUserDisplayName } from '../utils/user-display-name';
type ProgressRow = Pick<UserProgressModeRow, 'user_id' | 'progress_data'>;
type EditionRow = Pick<UserProgressModeRow, 'user_id' | 'game_edition'>;
export interface TeamProgressResponse {
  data: ProgressResponseData[];
  meta: {
    self: string;
    hiddenTeammates: string[];
  };
}
type TeamValidator = {
  revision: string;
  etag: string;
  tasks: symbol;
  hideout: symbol;
  aliases: symbol;
};
const validators = createMemoryCache(512);
// Compare immutable snapshots without keeping retired catalogs alive in the validator cache.
const identities = new WeakMap<object, symbol>();
function identity(snapshot: object): symbol {
  let id = identities.get(snapshot);
  if (!id) {
    id = Symbol();
    identities.set(snapshot, id);
  }
  return id;
}
/** GET /team/progress always reads current membership, even on a conditional hit. */
export async function handleGetTeamProgress(
  env: Env,
  token: ApiToken,
  gameMode: GameMode,
  ifNoneMatch: string | null = null
): Promise<ReadRepresentation | UnchangedRead> {
  const self = token.user_id;
  const snapshot = await readApiTeamProgress(env, self, gameMode);
  const members: (UserProgressModeRow & { fallback_display_name?: string | null })[] =
    snapshot?.members ?? (await readLegacyMembers(env, self, gameMode));
  const [tasks, hideout, aliases] = await Promise.all([
    getTasks(gameMode),
    getHideoutStations(gameMode),
    getTaskIdAliases(env, gameMode),
  ]);
  const key = JSON.stringify([env.SUPABASE_URL, self, gameMode]);
  const inputs = { tasks: identity(tasks), hideout: identity(hideout), aliases: identity(aliases) };
  const previous = validators.get<TeamValidator>(key);
  if (
    snapshot &&
    previous &&
    snapshot.revision === previous.revision &&
    inputs.tasks === previous.tasks &&
    inputs.hideout === previous.hideout &&
    inputs.aliases === previous.aliases &&
    etagMatches(ifNoneMatch, previous.etag)
  ) return { payload: null, etag: previous.etag };
  const data = await Promise.all(
    members.map(async (row) => {
      const raw = extractGameModeData(row);
      const progress = raw && hasMaterializedProgress(raw) ? reconcileTaskIdentities(raw, aliases) : null;
      // An explicit null from SQL means no fallback name, not an invitation to query Auth.
      let fallback = row.fallback_display_name;
      if (fallback === undefined) {
        const name = progress?.displayName;
        fallback = (typeof name === 'string' && name.trim()) || (await getUserDisplayName(env, row.user_id));
      }
      return transformProgress(progress, row.user_id, row.game_edition ?? 1, tasks, hideout, fallback);
    })
  );
  // Preserve the original solo/team property order: the ETag covers the serialized bytes.
  const result: TeamProgressResponse = {
    data,
    meta: data.length === 1 ? { hiddenTeammates: [], self } : { self, hiddenTeammates: [] },
  };
  const read = await prepareReadRepresentation(result);
  if (snapshot) {
    validators.set<TeamValidator>(key, { ...inputs, revision: snapshot.revision, etag: read.etag }, 300);
  }
  return read;
}
async function readLegacyMembers(
  env: Env,
  userId: string,
  gameMode: GameMode
): Promise<UserProgressModeRow[]> {
  const membershipRows = await fetchSupabaseJson<{ team_id: string }[]>(
    env,
    `/rest/v1/team_memberships?user_id=eq.${userId}&game_mode=eq.${gameMode}&select=team_id&limit=1`,
    'Failed to fetch team membership'
  );
  const teamId = membershipRows[0]?.team_id;
  const members = teamId
    ? await fetchSupabaseJson<{ user_id: string }[]>(
        env,
        `/rest/v1/team_memberships?team_id=eq.${teamId}&game_mode=eq.${gameMode}&select=user_id&order=user_id.asc`,
        'Failed to fetch team members'
      )
    : [];
  // If the caller left between the legacy membership reads, only return their own data.
  const memberIds = members.some((member) => member.user_id === userId)
    ? members.map((member) => member.user_id).sort()
    : [];
  const seasonNumber = await getGameModeSeasonNumber(env, gameMode);
  const filter = memberIds.length ? `in.(${memberIds.join(',')})` : `eq.${userId}&limit=1`;
  const progressPath = `/rest/v1/user_game_mode_progress?user_id=${filter}&game_mode=eq.${gameMode}&season_number=eq.${seasonNumber}&select=user_id,progress_data` as const;
  const editionsPath = `/rest/v1/user_progress?user_id=${filter}&select=user_id,game_edition` as const;
  const message = 'Failed to fetch team progress';
  const [progressRows, editionRows] = await Promise.all([
    fetchSupabaseJson<ProgressRow[]>(env, progressPath, message),
    fetchSupabaseJson<EditionRow[]>(env, editionsPath, message),
  ]);
  // Preserve first-row wins even if the upstream returns duplicate rows.
  const progressById = new Map(progressRows.reverse().map((row) => [row.user_id, row]));
  const editionById = new Map(editionRows.reverse().map((row) => [row.user_id, row]));
  return (memberIds.length ? memberIds : [userId]).map((id) => ({
    user_id: id,
    game_edition: editionById.get(id)?.game_edition ?? 1,
    progress_data: progressById.get(id)?.progress_data ?? null,
  }));
}
