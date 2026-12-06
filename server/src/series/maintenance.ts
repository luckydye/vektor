/** Series compaction and pruning run inside the core; this is the space-work adapter. */

import { invoke } from "#core/client.ts";
import type { SpaceStore } from "#db/client/store.ts";
import type { SpaceWork } from "#platform/spaceWork.ts";

export const seriesMaintenanceWork: SpaceWork = {
  name: "series maintenance",
  async run(store: SpaceStore): Promise<void> {
    await invoke(store, "series.maintain");
  },
  async nextAt(store: SpaceStore): Promise<Date | null> {
    const at = await invoke<number | null>(store, "series.nextMaintenanceAt");
    return at === null ? null : new Date(at);
  },
};
