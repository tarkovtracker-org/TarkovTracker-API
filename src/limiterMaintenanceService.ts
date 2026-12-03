import { WorkerEntrypoint } from 'cloudflare:workers';
import { assertMaintenanceVersion, type LimiterMaintenanceOptions } from './limiterMaintenance';
import type { Env } from './types';
export const MAINTENANCE_BATCH_LIMIT = 100;
const MAINTENANCE_CONCURRENCY = 4;
export type MaintenanceSummary = { version: string; processed: number; counts: Record<string, number> };
// Named service binding only. No fetch handler and no public router registration.
// Account holders able to create service bindings already have Worker authority.
export class LimiterMaintenance extends WorkerEntrypoint<Env> {
  async runBatch(ids: string[], options: LimiterMaintenanceOptions): Promise<MaintenanceSummary> {
    if (
      !Array.isArray(ids) || ids.length < 1 || ids.length > MAINTENANCE_BATCH_LIMIT ||
      ids.some((id) => typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id)) ||
      new Set(ids).size !== ids.length
    ) throw new TypeError('Invalid maintenance batch');
    assertMaintenanceVersion(options, this.env.CF_VERSION_METADATA?.id);
    // Validate every ID against this namespace before calling any object.
    const namespace = this.env.API_GATEWAY_LIMITER;
    const objectIds = ids.map((id) => namespace.idFromString(id));
    const summary: MaintenanceSummary = { version: options.expectedVersion, processed: 0, counts: {} };
    for (let start = 0; start < objectIds.length; start += MAINTENANCE_CONCURRENCY) {
      const settled = await Promise.allSettled(
        objectIds.slice(start, start + MAINTENANCE_CONCURRENCY).map(async (id) =>
          namespace.get(id).maintainExpiredState(options)
        )
      );
      for (const outcome of settled) {
        if (outcome.status === 'rejected') {
          summary.counts.error = (summary.counts.error ?? 0) + 1;
        } else {
          const { category, status } = outcome.value;
          const key = category + ':' + status;
          summary.counts[key] = (summary.counts[key] ?? 0) + 1;
          summary.processed++;
        }
      }
      // Settle all in-flight calls before reporting partial progress. Do not expose errors or IDs.
      if (summary.counts.error) break;
    }
    return summary;
  }
}
