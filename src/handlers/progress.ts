import {
  reconcileTaskIdentities,
  resolveTaskId,
  resolveObjectiveId,
} from '@tarkovtracker/progress-contracts/taskIdAliases';
import type { TaskIdAliasMapping } from '@tarkovtracker/progress-contracts/taskIdAliases';
import { getTaskIdAliases } from '../services/task-id-aliases';
import { capApiTaskUpdates } from '@tarkovtracker/progress-contracts/apiTaskUpdates';
import { applyTaskTransition } from '@tarkovtracker/progress-contracts/taskTransitions';
import { getUserDisplayName } from '@/utils/user-display-name';
import { hasMaterializedProgress } from '@tarkovtracker/progress-contracts/modeProgress';
import { getTasks, getHideoutStations } from '../services/tarkov';
import { etagMatches, prepareReadRepresentation } from '../responses';
import type { ReadRepresentation, UnchangedRead } from '../responses';
import { readApiProgress } from '../services/read-api-progress';
import { getGameModeSeasonNumber } from '../utils/gameMode';
import { logger } from '../utils/logger';
import { ProgressInputError } from '../utils/progress-input';
import { transformProgress } from '../utils/transform';
import type {
  Env,
  ApiToken,
  UserProgressModeRow,
  TaskState,
  BatchTaskUpdate,
  TaskCompletion,
  ApiTaskUpdate,
  ApiUpdateMeta,
  GameMode,
  ProgressDataField,
  TarkovTask,
  TarkovHideoutStation,
} from '../types';
interface ProgressMergePayload {
  taskCompletions?: Record<string, TaskCompletion>;
  taskObjectives?: Record<string, Record<string, unknown>>;
  set?: Record<string, unknown>;
}
async function getWritableTasks(
  gameMode: GameMode,
  taskIds: readonly string[],
  aliases: TaskIdAliasMapping
): Promise<TarkovTask[]> {
  const tasks = await getTasks(gameMode);
  const knownIds = new Set([...tasks.map((task) => task.id), ...Object.values(aliases.tasks)]);
  if (!taskIds.every((id) => knownIds.has(id))) {
    throw new ProgressInputError('Unknown task ID for token game mode');
  }
  return tasks;
}
async function validateObjectiveId(
  gameMode: GameMode,
  objectiveId: string,
  aliases: TaskIdAliasMapping
): Promise<void> {
  const tasks = await getTasks(gameMode);
  const known = tasks.some((task) =>
    task.objectives?.some((objective) => objective.id === objectiveId)
  );
  if (!known && !Object.values(aliases.objectives).some((target) => target.id === objectiveId))
    throw new ProgressInputError('Unknown objective ID for token game mode');
}
function snapshotCompletions(taskCompletions: Record<string, TaskCompletion>): Map<string, string> {
  return new Map(Object.entries(taskCompletions).map(([id, value]) => [id, JSON.stringify(value)]));
}
function diffCompletions(
  taskCompletions: Record<string, TaskCompletion>,
  before: Map<string, string>
): Record<string, TaskCompletion> {
  const changed: Record<string, TaskCompletion> = {};
  for (const [id, value] of Object.entries(taskCompletions)) {
    if (before.get(id) !== JSON.stringify(value)) {
      changed[id] = value;
    }
  }
  return changed;
}
/**
 * Persist a partial progress update atomically via the merge_progress_data
 * RPC. Only the supplied keys are merged server-side, so concurrent writers
 * cannot overwrite each other's unrelated changes, and a write against a
 * missing progress row fails loudly instead of silently updating nothing.
 */
async function mergeProgressData(
  env: Env,
  token: ApiToken,
  dataField: ProgressDataField,
  payload: ProgressMergePayload,
  logContext: { action: string; taskIds?: string[] }
): Promise<void> {
  const startedAt = Date.now();
  const body = JSON.stringify({
    p_user_id: token.user_id,
    p_field: dataField,
    p_task_completions: payload.taskCompletions ?? null,
    p_task_objectives: payload.taskObjectives ?? null,
    p_set: payload.set ?? null,
  });
  const res = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/merge_progress_data`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
      apikey: env.SUPABASE_SERVICE_ROLE_KEY,
      'Content-Type': 'application/json',
    },
    body,
  });
  const logEntry = {
    action: logContext.action,
    userId: token.user_id,
    tokenId: token.token_id,
    taskIds: logContext.taskIds,
    payloadBytes: body.length,
    status: res.status,
    durationMs: Date.now() - startedAt,
  };
  if (!res.ok) {
    logger.error('progress write failed', logEntry);
    throw new Error(`Failed to save progress update (HTTP ${res.status})`);
  }
  const updatedRows = Number(await res.text());
  if (!Number.isFinite(updatedRows) || updatedRows < 1) {
    logger.error('progress write matched no row', logEntry);
    throw new Error('Progress row not found for user');
  }
  logger.info('progress write', logEntry);
}
const getProgressDataField = (gameMode: GameMode): ProgressDataField => {
  if (gameMode === 'pve') return 'pve_data';
  if (gameMode === 'seasonal') return 'seasonal_data';
  return 'pvp_data';
};
const getServiceHeaders = (env: Env) => ({
  Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
  apikey: env.SUPABASE_SERVICE_ROLE_KEY,
});
/** Row shape selected from the materialized per-mode progress table. */
interface ProgressModeRowFragment {
  progress_data: UserProgressModeRow['progress_data'];
  user_id: string;
}
/** Account metadata selected from `user_progress`. */
interface ProgressMetadataRow {
  game_edition: number | null;
  user_id: string;
}
async function fetchProgressRowPair(
  env: Env,
  userId: string,
  gameMode: GameMode,
  seasonNumber: number
): Promise<{
  gameEdition: number;
  modeText: string;
}> {
  const modeUrl = `${env.SUPABASE_URL}/rest/v1/user_game_mode_progress?user_id=eq.${userId}&game_mode=eq.${gameMode}&season_number=eq.${seasonNumber}&select=user_id,progress_data&limit=1`;
  const metadataUrl = `${env.SUPABASE_URL}/rest/v1/user_progress?user_id=eq.${userId}&select=user_id,game_edition&limit=1`;
  const [modeResponse, metadataResponse] = await Promise.all([
    fetch(modeUrl, { headers: getServiceHeaders(env) }),
    fetch(metadataUrl, { headers: getServiceHeaders(env) }),
  ]);
  if (!modeResponse.ok || !metadataResponse.ok) {
    throw new Error('Failed to fetch user progress');
  }
  const [modeText, metadataRows] = await Promise.all([
    modeResponse.text(),
    metadataResponse.json<ProgressMetadataRow[]>(),
  ]);
  return { modeText, gameEdition: metadataRows[0]?.game_edition ?? 1 };
}
const asProgressRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
async function fetchCurrentProgressData(
  env: Env,
  userId: string,
  gameMode: GameMode
): Promise<Record<string, unknown>> {
  const seasonNumber = await getGameModeSeasonNumber(env, gameMode);
  const modeUrl = `${env.SUPABASE_URL}/rest/v1/user_game_mode_progress?user_id=eq.${userId}&game_mode=eq.${gameMode}&season_number=eq.${seasonNumber}&select=progress_data&limit=1`;
  const modeResponse = await fetch(modeUrl, {
    headers: getServiceHeaders(env),
  });
  if (!modeResponse.ok) throw new Error('Failed to fetch user progress');
  const modeRows = (await modeResponse.json()) as Array<{
    progress_data: Record<string, unknown> | null;
  }>;
  const modeProgress = modeRows[0]?.progress_data ?? null;
  return hasMaterializedProgress(modeProgress) ? asProgressRecord(modeProgress) : {};
}
const orderRequestedFirst = (
  updateMap: Map<string, TaskState>,
  requestedIds: readonly string[]
): ApiTaskUpdate[] => {
  const requested = new Set(requestedIds.filter((id) => updateMap.has(id)));
  const ordered = [...requested, ...[...updateMap.keys()].filter((id) => !requested.has(id))];
  return ordered.map((id) => ({ id, state: updateMap.get(id) as TaskState }));
};
const buildApiUpdateMeta = (updates: ApiTaskUpdate[], timestamp: number): ApiUpdateMeta => {
  return {
    id: crypto.randomUUID(),
    at: timestamp,
    source: 'api',
    ...capApiTaskUpdates(updates),
  };
};
type CatalogInputs = {
  aliases: TaskIdAliasMapping;
  tasks: TarkovTask[];
  hideout: TarkovHideoutStation[];
};
type ProgressViewInputs = CatalogInputs & {
  gameEdition: number;
  fallbackDisplayName: string | null;
};
type ProgressReadInputs = ProgressViewInputs & { modeText: string };
type CachedProgressRead = ProgressReadInputs & {
  hasDisplayName: boolean;
  representation: ReadRepresentation;
};
const MAX_PROGRESS_READS = 32;
const MAX_PROGRESS_READ_BYTES = 128 * 1024;
const progressReads = new Map<string, CachedProgressRead>();
function matchesCatalog(previous: CatalogInputs, inputs: CatalogInputs): boolean {
  return (
    previous.aliases === inputs.aliases &&
    previous.tasks === inputs.tasks &&
    previous.hideout === inputs.hideout
  );
}
function matchesProgressRead(previous: CachedProgressRead, inputs: ProgressReadInputs): boolean {
  return (
    previous.gameEdition === inputs.gameEdition &&
    previous.fallbackDisplayName === inputs.fallbackDisplayName &&
    matchesCatalog(previous, inputs)
  );
}
function rememberProgressRead(key: string, entry: CachedProgressRead): void {
  progressReads.delete(key);
  if (entry.modeText.length * 2 + entry.representation.payload.byteLength > MAX_PROGRESS_READ_BYTES)
    return;
  if (progressReads.size === MAX_PROGRESS_READS) {
    const oldest = progressReads.keys().next();
    if (!oldest.done) progressReads.delete(oldest.value);
  }
  progressReads.set(key, entry);
}
function parseProgressRead(modeText: string) {
  const [row] = JSON.parse(modeText) as ProgressModeRowFragment[];
  return hasMaterializedProgress(row?.progress_data) ? row.progress_data : null;
}
function hasStoredDisplayName(progress: UserProgressModeRow['progress_data']): boolean {
  const name = progress?.displayName;
  return typeof name === 'string' && name.trim().length > 0;
}
function buildProgressRead(
  rawProgress: UserProgressModeRow['progress_data'],
  userId: string,
  gameMode: GameMode,
  { aliases, gameEdition, tasks, hideout, fallbackDisplayName }: ProgressViewInputs
): Promise<ReadRepresentation> {
  const progressData = rawProgress ? reconcileTaskIdentities(rawProgress, aliases) : null;
  return prepareReadRepresentation({
    data: transformProgress(progressData, userId, gameEdition, tasks, hideout, fallbackDisplayName),
    meta: { self: userId, gameMode },
  });
}
/** Build the private representation for GET /progress. */
export async function handleGetProgress(
  env: Env,
  token: ApiToken,
  gameMode: GameMode
): Promise<ReadRepresentation> {
  const userId = token.user_id;
  const season = await getGameModeSeasonNumber(env, gameMode);
  const { modeText, gameEdition } = await fetchProgressRowPair(env, userId, gameMode, season);
  const key = JSON.stringify([env.SUPABASE_URL, userId, gameMode, season]);
  const previous = progressReads.get(key);
  const matchingRow = previous?.modeText === modeText ? previous : undefined;
  const parsed = matchingRow ? undefined : parseProgressRead(modeText);
  // Task identity reconciliation only rewrites task-keyed fields.
  const hasDisplayName = matchingRow?.hasDisplayName ?? hasStoredDisplayName(parsed ?? null);
  const aliases = await getTaskIdAliases(env, gameMode);
  const fallbackDisplayName = hasDisplayName ? null : await getUserDisplayName(env, userId);
  const [tasks, hideout] = await Promise.all([
    getTasks(gameMode),
    getHideoutStations(gameMode),
  ]);
  // Recheck the same sources on every request. Catalog and alias refreshes replace
  // their snapshots, so even a catalog-only change invalidates this representation.
  const inputs = { modeText, gameEdition, fallbackDisplayName, aliases, tasks, hideout };
  if (matchingRow && matchesProgressRead(matchingRow, inputs)) {
    rememberProgressRead(key, matchingRow);
    return matchingRow.representation;
  }
  const rawProgress = parsed === undefined ? parseProgressRead(modeText) : parsed;
  const representation = await buildProgressRead(rawProgress, userId, gameMode, inputs);
  rememberProgressRead(key, { ...inputs, hasDisplayName, representation });
  return representation;
}
type ProgressValidator = ProgressViewInputs & {
  revision: string;
  etag: string;
  hasDisplayName: boolean;
};
const MAX_PROGRESS_VALIDATORS = 512;
const progressValidators = new Map<string, ProgressValidator>();
function rememberProgressValidator(key: string, validator: ProgressValidator): void {
  progressValidators.delete(key);
  if (progressValidators.size === MAX_PROGRESS_VALIDATORS) {
    const oldest = progressValidators.keys().next();
    if (!oldest.done) progressValidators.delete(oldest.value);
  }
  progressValidators.set(key, validator);
}
export async function handleRevisionedGetProgress(
  env: Env,
  token: ApiToken,
  ifNoneMatch: string | null
): Promise<ReadRepresentation | UnchangedRead> {
  const { user_id: userId, game_mode: gameMode } = token;
  const season = await getGameModeSeasonNumber(env, gameMode);
  const key = JSON.stringify([env.SUPABASE_URL, userId, gameMode, season]);
  const previous = progressValidators.get(key);
  const [aliases, tasks, hideout] = await Promise.all([
    getTaskIdAliases(env, gameMode),
    getTasks(gameMode),
    getHideoutStations(gameMode),
  ]);
  const catalog = { aliases, tasks, hideout };
  const candidate =
    previous &&
    ifNoneMatch?.trim() !== '*' &&
    etagMatches(ifNoneMatch, previous.etag) &&
    matchesCatalog(previous, catalog)
      ? previous
      : undefined;
  const candidateName =
    candidate?.hasDisplayName === false ? await getUserDisplayName(env, userId) : undefined;
  const known = candidate?.fallbackDisplayName === (candidateName ?? null) ? candidate : undefined;
  const snapshot = await readApiProgress(env, userId, gameMode, season, known);
  if (snapshot.unchanged && known) {
    rememberProgressValidator(key, known);
    return { etag: known.etag, payload: null };
  }
  const rawProgress = hasMaterializedProgress(snapshot.progress_data) ? snapshot.progress_data : null;
  const hasDisplayName = hasStoredDisplayName(rawProgress);
  const fallbackDisplayName = hasDisplayName
    ? null
    : candidateName === undefined
      ? await getUserDisplayName(env, userId)
      : candidateName;
  const inputs = { ...catalog, gameEdition: snapshot.game_edition, fallbackDisplayName };
  const representation = await buildProgressRead(rawProgress, userId, gameMode, inputs);
  if (snapshot.revision) {
    rememberProgressValidator(key, {
      ...inputs,
      revision: snapshot.revision,
      etag: representation.etag,
      hasDisplayName,
    });
  } else {
    progressValidators.delete(key);
  }
  return representation;
}
/**
 * Handle POST /api/progress/level/:levelValue - Update player level
 */
export async function handleUpdateLevel(
  env: Env,
  token: ApiToken,
  level: number,
  gameMode: GameMode
): Promise<{ level: number; message: string }> {
  const dataField = getProgressDataField(gameMode);
  await mergeProgressData(env, token, dataField, { set: { level } }, { action: 'update-level' });
  return { level, message: 'Level updated successfully' };
}
/**
 * Handle POST /api/progress/task/objective/:objectiveId - Update task objective
 */
export async function handleUpdateObjective(
  env: Env,
  token: ApiToken,
  objectiveId: string,
  update: { state?: string; count?: number },
  gameMode: GameMode
): Promise<{
  objectiveId: string;
  state?: string;
  count?: number;
  message: string;
}> {
  const aliases = await getTaskIdAliases(env, gameMode);
  objectiveId = resolveObjectiveId(objectiveId, aliases);
  await validateObjectiveId(gameMode, objectiveId, aliases);
  const dataField = getProgressDataField(gameMode);
  const updateTime = Date.now();
  // Build the patch from `update` only and let the RPC's per-key objective
  // merge preserve untouched fields server-side. Reading the current objective
  // here would race a concurrent writer and could carry a stale `complete` or
  // `count` back into the merge, reintroducing the lost-update this refactor
  // fixes. Every objective write bumps `timestamp` to mark last touch.
  const objectiveData: Record<string, unknown> = {};
  if (update.state !== undefined) {
    objectiveData.complete = update.state === 'completed';
    objectiveData.timestamp = updateTime;
  }
  if (update.count !== undefined) {
    objectiveData.count = update.count;
    objectiveData.timestamp = updateTime;
  }
  await mergeProgressData(
    env,
    token,
    dataField,
    { taskObjectives: { [objectiveId]: objectiveData } },
    { action: 'update-objective', taskIds: [objectiveId] }
  );
  return {
    objectiveId,
    ...(update.state !== undefined && { state: update.state }),
    ...(update.count !== undefined && { count: update.count }),
    message: 'Task objective updated successfully',
  };
}
/**
 * Handle POST /api/progress/task/:taskId - Update single task
 */
export async function handleUpdateTask(
  env: Env,
  token: ApiToken,
  taskId: string,
  state: TaskState,
  gameMode: GameMode
): Promise<{ taskId: string; state: string; message: string }> {
  const aliases = await getTaskIdAliases(env, gameMode);
  taskId = resolveTaskId(taskId, aliases);
  const tasks = await getWritableTasks(gameMode, [taskId], aliases);
  const updateTime = Date.now();
  const dataField = getProgressDataField(gameMode);
  const currentData = reconcileTaskIdentities(
    await fetchCurrentProgressData(env, token.user_id, gameMode),
    aliases
  );
  const taskCompletions = (currentData.taskCompletions as Record<string, TaskCompletion>) || {};
  const beforeSnapshot = snapshotCompletions(taskCompletions);
  const updateMap = new Map<string, TaskState>();
  applyTaskTransition(
    taskCompletions,
    tasks,
    { taskId, state },
    { timestamp: updateTime, updates: updateMap }
  );
  const changedCompletions = diffCompletions(taskCompletions, beforeSnapshot);
  const set: Record<string, unknown> = {};
  if (updateMap.size > 0) {
    set.lastApiUpdate = buildApiUpdateMeta(orderRequestedFirst(updateMap, [taskId]), updateTime);
  }
  await mergeProgressData(
    env,
    token,
    dataField,
    { taskCompletions: changedCompletions, ...(updateMap.size > 0 && { set }) },
    { action: 'update-task', taskIds: [taskId] }
  );
  return { taskId, state, message: 'Task updated successfully' };
}
/**
 * Handle POST /api/progress/tasks - Batch update tasks
 */
export async function handleUpdateTasks(
  env: Env,
  token: ApiToken,
  updates: BatchTaskUpdate[],
  gameMode: GameMode
): Promise<{ updatedTasks: string[]; message: string }> {
  const aliases = await getTaskIdAliases(env, gameMode);
  updates = updates.map((update) => ({
    ...update,
    id: resolveTaskId(update.id, aliases),
  }));
  const tasks = await getWritableTasks(
    gameMode,
    updates.map((update) => update.id),
    aliases
  );
  const dataField = getProgressDataField(gameMode);
  const updateTime = Date.now();
  // Fetch current data
  const currentData = reconcileTaskIdentities(
    await fetchCurrentProgressData(env, token.user_id, gameMode),
    aliases
  );
  const taskCompletions = (currentData.taskCompletions as Record<string, TaskCompletion>) || {};
  const beforeSnapshot = snapshotCompletions(taskCompletions);
  const updateMap = new Map<string, TaskState>();
  const explicitTaskIds = new Set(updates.map((update) => update.id));
  for (const update of updates) {
    applyTaskTransition(
      taskCompletions,
      tasks,
      { taskId: update.id, state: update.state },
      {
        timestamp: updateTime,
        updates: updateMap,
        protectedTaskIds: explicitTaskIds,
      }
    );
  }
  const changedCompletions = diffCompletions(taskCompletions, beforeSnapshot);
  const set: Record<string, unknown> = {};
  if (updateMap.size > 0) {
    set.lastApiUpdate = buildApiUpdateMeta(
      orderRequestedFirst(
        updateMap,
        updates.map((update) => update.id)
      ),
      updateTime
    );
  }
  await mergeProgressData(
    env,
    token,
    dataField,
    { taskCompletions: changedCompletions, ...(updateMap.size > 0 && { set }) },
    { action: 'update-tasks', taskIds: updates.map((u) => u.id) }
  );
  return {
    updatedTasks: updates.map((u) => u.id),
    message: 'Tasks updated successfully',
  };
}
