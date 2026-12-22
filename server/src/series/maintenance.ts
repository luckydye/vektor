import { invoke } from "#core/client.ts";
import type { Services } from "#services/services.ts";
import type { SpaceWork } from "#services/spaceWorkType.ts";

export const seriesMaintenanceWork: SpaceWork = {
  name: "series maintenance",
  async run(services: Services, spaceId: string): Promise<void> {
    await invoke(spaceId, "series.maintain");
  },
  async nextAt(services: Services, spaceId: string): Promise<Date | null> {
    return invoke(spaceId, "series.nextMaintenanceAt");
  },
};
