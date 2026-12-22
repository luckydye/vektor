import { invoke } from "#core/client.ts";
import type { Platform } from "#platform/platform.ts";
import type { SpaceWork } from "#platform/spaceWorkType.ts";

export const seriesMaintenanceWork: SpaceWork = {
  name: "series maintenance",
  async run(platform: Platform, spaceId: string): Promise<void> {
    await invoke(spaceId, "series.maintain");
  },
  async nextAt(platform: Platform, spaceId: string): Promise<Date | null> {
    return invoke(spaceId, "series.nextMaintenanceAt");
  },
};
