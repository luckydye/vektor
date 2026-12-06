/**
 * The one cutover to the canvas object store (see docs/canvas-format.md,
 * Migration): the core converts every canvas JSON snapshot, and each revision,
 * into a base. A canvas whose row already names a base is skipped, so an
 * interrupted run resumes where it stopped.
 */

import { invoke } from "#core/client.ts";
import { listActiveSpaceIds } from "#db/auth/spaceIndex.ts";
import { openSpaceStore } from "#db/client/store.ts";
import type { Platform } from "#platform/platform.ts";

export async function migrateCanvases(platform: Platform): Promise<void> {
  for (const spaceId of await listActiveSpaceIds(platform)) {
    const store = await openSpaceStore(platform, spaceId);
    await invoke(store, "canvas.migrate");
  }
}
