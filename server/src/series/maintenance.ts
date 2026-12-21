import { invoke } from "#core/client.ts";
import type { SpaceStore } from "#db/client/store.ts";
import type { SpaceWork } from "#platform/spaceWorkType.ts";

export const seriesMaintenanceWork: SpaceWork = {
  name: "series maintenance",
  async run(store: SpaceStore): Promise<void> {
    await invoke(store, "series.maintain");
  },
  async nextAt(store: SpaceStore): Promise<Date | null> {
    return invoke(store, "series.nextMaintenanceAt");
  },
};
