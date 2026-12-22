import { textExtractionWork } from "#files/textExtraction.ts";
import { workflowScheduleWork } from "#jobs/cronScheduler.ts";
import { emailNotificationWork } from "#notifications/worker.ts";
import { appLogger } from "#observability/logger.ts";
import type { Platform } from "#platform/platform.ts";
import type { SpaceWork } from "#platform/spaceWorkType.ts";
import { seriesMaintenanceWork } from "#series/maintenance.ts";

export type { SpaceWork };

const work: SpaceWork[] = [
  workflowScheduleWork,
  seriesMaintenanceWork,
  emailNotificationWork,
  textExtractionWork,
];

export async function runSpaceWork(
  platform: Platform,
  spaceId: string,
  now: Date,
): Promise<Date | null> {
  for (const entry of work) {
    try {
      await entry.run(platform, spaceId, now);
    } catch (error) {
      appLogger.error("Background work failed", { spaceId, work: entry.name, error });
    }
  }

  let next: Date | null = null;
  for (const entry of work) {
    const at = await entry.nextAt(platform, spaceId, now);
    if (at && (!next || at < next)) next = at;
  }
  return next;
}
