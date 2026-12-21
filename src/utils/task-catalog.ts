import { createProgressInvalidator } from '@tarkovtracker/progress-contracts/progressInvalidation';
import type { TarkovTask } from '../types';
const catalogInvalidators = new WeakMap<
  readonly TarkovTask[],
  ReturnType<typeof createProgressInvalidator>
>();
function indexTasks(tasks: readonly TarkovTask[]) {
  const knownTaskIds = new Set<string>();
  const knownObjectiveIds = new Set<string>();
  for (const task of tasks) {
    knownTaskIds.add(task.id);
    for (const objective of task.objectives ?? []) knownObjectiveIds.add(objective.id);
  }
  return { knownTaskIds, knownObjectiveIds };
}
const indexes = new WeakMap<readonly TarkovTask[], ReturnType<typeof indexTasks>>();
export function taskCatalogIds(tasks: readonly TarkovTask[]) {
  return indexes.get(tasks) ?? indexTasks(tasks);
}
function freezeCatalogValue(value: unknown): void {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return;
  Object.values(value).forEach(freezeCatalogValue);
  Object.freeze(value);
}
/** Register only normalized public catalogs. Arbitrary caller-owned arrays are not memoized. */
export function prepareTaskCatalog(tasks: TarkovTask[]): void {
  freezeCatalogValue(tasks);
  indexes.set(tasks, indexTasks(tasks));
  catalogInvalidators.set(tasks, createProgressInvalidator(tasks));
}
export function getTaskCatalogInvalidator(tasks: readonly TarkovTask[]) {
  return catalogInvalidators.get(tasks);
}
