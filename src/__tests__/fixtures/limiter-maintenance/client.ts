import { WorkerEntrypoint } from 'cloudflare:workers';
import type { LimiterMaintenanceOptions } from '../../../limiterMaintenance';
import type { MaintenanceSummary } from '../../../limiterMaintenanceService';
import type { LimiterMaintenance } from './worker';
export default class extends WorkerEntrypoint<{ MAINTENANCE: Service<LimiterMaintenance> }> {
  async versionForTest(): Promise<string | undefined> {
    return this.env.MAINTENANCE.versionForTest();
  }
  async runBatch(ids: string[], options: LimiterMaintenanceOptions): Promise<MaintenanceSummary> {
    return this.env.MAINTENANCE.runBatch(ids, options);
  }
}
