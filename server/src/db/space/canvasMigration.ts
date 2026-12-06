import { invoke } from "#core/client.ts";
import { listActiveSpaceIds } from "#db/auth/spaceIndex.ts";

import type { Platform } from "#platform/platform.ts";

export async function migrateCanvases(platform: Platform): Promise<void> {
  for (const spaceId of await listActiveSpaceIds(platform)) {
    const store = { platform: platform, spaceId: spaceId };
    await invoke(store, "canvas.migrate");
  }
}
