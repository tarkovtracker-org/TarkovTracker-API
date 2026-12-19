import { reconcileTaskIdentities } from '@tarkovtracker/progress-contracts/taskIdAliases';
import type { TaskIdAliasMapping } from '@tarkovtracker/progress-contracts/taskIdAliases';
import { getTaskIdAliases } from '../services/task-id-aliases';
import { getUserDisplayName } from '../utils/user-display-name';
import { hasMaterializedProgress } from '@tarkovtracker/progress-contracts/modeProgress';
import { getTasks, getHideoutStations } from '../services/tarkov';
import { fetchSupabaseJson } from '../services/supabase';
import { getGameModeSeasonNumber } from '../utils/gameMode';
import { extractGameModeData, transformProgress } from '../utils/transform';
import type { Env, ApiToken, GameMode, UserProgressModeRow, ProgressResponseData } from '../types';
// Team member from database
interface TeamMember {
  user_id: string;
}
// User system row with team info
interface TeamMembershipRow {
  team_id: string;
}
type ProgressRow = {
  progress_data: UserProgressModeRow['progress_data'];
  user_id: string;
};
type EditionRow = {
  game_edition: number | null;
  user_id: string;
};
// Team progress response format (matching RatScanner expectations)
export interface TeamProgressResponse {
  data: ProgressResponseData[];
  meta: {
    self: string;
    hiddenTeammates: string[];
  };
}
const buildProgressResponse = (
  self: string,
  data: ProgressResponseData[]
): TeamProgressResponse => ({
  data,
  meta: { hiddenTeammates: [], self },
});
const fetchUserModeRow = async (
  env: Env,
  userId: string,
  gameMode: GameMode,
  seasonNumber: number
): Promise<UserProgressModeRow> => {
  const editionSelect = 'user_id,game_edition';
  const progressPath = `/rest/v1/user_game_mode_progress?user_id=eq.${userId}&game_mode=eq.${gameMode}&season_number=eq.${seasonNumber}&select=user_id,progress_data&limit=1` as const;
  const editionPath = `/rest/v1/user_progress?user_id=eq.${userId}&select=${editionSelect}&limit=1` as const;
  const message = 'Failed to fetch user progress';
  const [progressRows, editionRows] = await Promise.all([
    fetchSupabaseJson<ProgressRow[]>(env, progressPath, message),
    fetchSupabaseJson<EditionRow[]>(env, editionPath, message),
  ]);
  const editionRow = editionRows[0];
  return {
    user_id: progressRows[0]?.user_id ?? userId,
    game_edition: editionRow?.game_edition ?? 1,
    progress_data: hasMaterializedProgress(progressRows[0]?.progress_data)
      ? progressRows[0]!.progress_data
      : null,
  };
};
const transformUserModeRow = async (
  env: Env,
  row: UserProgressModeRow,
  userId: string,
  gameMode: GameMode,
  seasonNumber: number
): Promise<ProgressResponseData> => {
  const [tasks, hideoutStations, aliases] = await Promise.all([
    getTasks(gameMode),
    getHideoutStations(gameMode),
    getTaskIdAliases(env, gameMode),
  ]);
  return buildProgressData(env, row, userId, gameMode, seasonNumber, tasks, hideoutStations, aliases);
};
// Membership and source rows are read before this cache. Never retain a team roster.
type MemberProjection = {
  tasks: Awaited<ReturnType<typeof getTasks>>;
  hideoutStations: Awaited<ReturnType<typeof getHideoutStations>>;
  aliases: TaskIdAliasMapping;
  input: string;
  output: string;
};
const memberProjections = new Map<string, MemberProjection>();
const buildProgressData = async (
  env: Env,
  row: UserProgressModeRow,
  userId: string,
  gameMode: GameMode,
  seasonNumber: number,
  tasks: Awaited<ReturnType<typeof getTasks>>,
  hideoutStations: Awaited<ReturnType<typeof getHideoutStations>>,
  aliases: TaskIdAliasMapping
): Promise<ProgressResponseData> => {
  const rawProgress = extractGameModeData(row);
  const storedDisplayName =
    typeof rawProgress?.displayName === 'string' ? rawProgress.displayName.trim() : '';
  const fallbackDisplayName = storedDisplayName || (await getUserDisplayName(env, userId));
  const key = JSON.stringify([env.SUPABASE_URL, userId, gameMode, seasonNumber]);
  const input = JSON.stringify([row.game_edition, fallbackDisplayName, rawProgress]);
  const previous = memberProjections.get(key);
  if (
    previous?.tasks === tasks &&
    previous.hideoutStations === hideoutStations &&
    previous.aliases === aliases &&
    previous.input === input
  ) {
    return JSON.parse(previous.output) as ProgressResponseData;
  }
  const data = transformProgress(
    rawProgress ? reconcileTaskIdentities(rawProgress, aliases) : null,
    userId,
    row.game_edition ?? 1,
    tasks,
    hideoutStations,
    fallbackDisplayName
  );
  memberProjections.delete(key);
  const maxChars = 64 * 1024;
  if (input.length > maxChars) return data;
  const output = JSON.stringify(data);
  if (input.length + output.length <= maxChars) {
    if (memberProjections.size >= 32) {
      const oldest = memberProjections.keys().next();
      if (!oldest.done) memberProjections.delete(oldest.value);
    }
    memberProjections.set(key, { tasks, hideoutStations, aliases, input, output });
  }
  return data;
};
/**
 * Handle GET /api/team/progress - Return team progress
 */
export async function handleGetTeamProgress(
  env: Env,
  token: ApiToken,
  gameMode: GameMode
): Promise<TeamProgressResponse> {
  const membershipRows = await fetchSupabaseJson<TeamMembershipRow[]>(
    env,
    `/rest/v1/team_memberships?user_id=eq.${token.user_id}&game_mode=eq.${gameMode}&select=team_id&limit=1`,
    'Failed to fetch team membership'
  );
  const teamId = membershipRows[0]?.team_id ?? null;
  // If user is not in a team, return just their own progress
  if (!teamId) {
    return await getSoloProgress(env, token, gameMode);
  }
  // Step 2: Get all team members from team_memberships
  const members = await fetchSupabaseJson<TeamMember[]>(
    env,
    `/rest/v1/team_memberships?team_id=eq.${teamId}&game_mode=eq.${gameMode}&select=user_id&order=user_id.asc`,
    'Failed to fetch team members'
  );
  const memberIds = members.map((member) => member.user_id).sort();
  // If no members found, return solo progress
  if (memberIds.length === 0) {
    return await getSoloProgress(env, token, gameMode);
  }
  const seasonNumber = await getGameModeSeasonNumber(env, gameMode);
  const ids = memberIds.join(',');
  const editionSelect = 'user_id,game_edition';
  const progressPath = `/rest/v1/user_game_mode_progress?user_id=in.(${ids})&game_mode=eq.${gameMode}&season_number=eq.${seasonNumber}&select=user_id,progress_data` as const;
  const editionsPath = `/rest/v1/user_progress?user_id=in.(${ids})&select=${editionSelect}` as const;
  const message = 'Failed to fetch team progress';
  const [progressRows, editionRows] = await Promise.all([
    fetchSupabaseJson<ProgressRow[]>(env, progressPath, message),
    fetchSupabaseJson<EditionRow[]>(env, editionsPath, message),
  ]);
  // Step 4: Fetch task and hideout data (cached)
  const [tasks, hideoutStations, aliases] = await Promise.all([
    getTasks(gameMode),
    getHideoutStations(gameMode),
    getTaskIdAliases(env, gameMode),
  ]);
  // Step 5: Transform progress for each team member
  const teamProgress: ProgressResponseData[] = await Promise.all(
    memberIds.map(async (memberId) => {
      const progressRow = progressRows.find((row) => row.user_id === memberId);
      const editionRow = editionRows.find((row) => row.user_id === memberId);
      const row: UserProgressModeRow = {
        user_id: memberId,
        game_edition: editionRow?.game_edition ?? 1,
        progress_data: hasMaterializedProgress(progressRow?.progress_data)
          ? progressRow!.progress_data
          : null,
      };
      return buildProgressData(env, row, memberId, gameMode, seasonNumber, tasks, hideoutStations, aliases);
    })
  );
  return {
    data: teamProgress,
    meta: {
      self: token.user_id,
      hiddenTeammates: [], // No hidden teammates in current implementation
    },
  };
}
/**
 * Get solo progress when user is not in a team
 */
async function getSoloProgress(
  env: Env,
  token: ApiToken,
  gameMode: GameMode
): Promise<TeamProgressResponse> {
  const season = await getGameModeSeasonNumber(env, gameMode);
  const row = await fetchUserModeRow(env, token.user_id, gameMode, season);
  const data = await transformUserModeRow(env, row, token.user_id, gameMode, season);
  return buildProgressResponse(token.user_id, [data]);
}
