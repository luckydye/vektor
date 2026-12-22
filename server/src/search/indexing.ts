import { invoke } from "#core/client.ts";
import { appLogger } from "#observability/logger.ts";
import type { Platform } from "#platform/platform.ts";

export async function rebuildSearchIndex(
  platform: Platform,
  spaceId: string,
): Promise<void> {
  await invoke(spaceId, "search.rebuild");
}

const staleIndexRefreshes = new Map<string, Promise<void>>();

/**
 * Re-embeds a space's stale documents in the background, one refresh per space at a time,
 * so callers never wait on the embedding model and overlapping triggers do no duplicate work.
 */
export function scheduleStaleIndexRefresh(platform: Platform, spaceId: string): void {
  if (staleIndexRefreshes.has(spaceId)) return;
  const refresh = invoke(spaceId, "search.refreshStaleDocumentIndexes")
    .then(
      () => undefined,
      (error: unknown) => {
        appLogger.error("Refreshing stale search indexes failed", {
          spaceId,
          error,
        });
      },
    )
    .finally(() => staleIndexRefreshes.delete(spaceId));
  staleIndexRefreshes.set(spaceId, refresh);
}
