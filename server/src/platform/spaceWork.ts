import { openSpaceStore, type SpaceStore } from "#db/client/store.ts";
import { workflowScheduleWork } from "#jobs/cronScheduler.ts";
import { emailNotificationWork } from "#notifications/worker.ts";
import { appLogger } from "#observability/logger.ts";
import type { Platform } from "#platform/platform.ts";
import { seriesMaintenanceWork } from "#series/maintenance.ts";

export interface SpaceWork {
  name: string;
  run(store: SpaceStore, now: Date): Promise<void>;
  nextAt(store: SpaceStore, now: Date): Promise<Date | null>;
}

const work: SpaceWork[] = [
  workflowScheduleWork,
  seriesMaintenanceWork,
  emailNotificationWork,
];

export async function runSpaceWork(
  platform: Platform,
  spaceId: string,
  now: Date,
): Promise<Date | null> {
  const store = await openSpaceStore(platform, spaceId);
  for (const entry of work) {
    try {
      await entry.run(store, now);
    } catch (error) {
      appLogger.error("Background work failed", { spaceId, work: entry.name, error });
    }
  }

  let next: Date | null = null;
  for (const entry of work) {
    const at = await entry.nextAt(store, now);
    if (at && (!next || at < next)) next = at;
  }
  return next;
}
