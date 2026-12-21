import { invoke } from "#core/client.ts";
import type { SpaceStore } from "#db/client/store.ts";
import { appLogger } from "#observability/logger.ts";

export async function updateDocumentEmbedding(
  s: SpaceStore,
  documentId: string,
): Promise<void> {
  await invoke(s, "search.updateDocumentEmbedding", { id: documentId });
}

export async function rebuildSearchIndex(s: SpaceStore): Promise<void> {
  await invoke(s, "search.rebuild");
}

const staleIndexRefreshes = new Map<string, Promise<void>>();

/**
 * Re-embeds a space's stale documents in the background, one refresh per space at a time,
 * so callers never wait on the embedding model and overlapping triggers do no duplicate work.
 */
export function scheduleStaleIndexRefresh(s: SpaceStore): void {
  if (staleIndexRefreshes.has(s.spaceId)) return;
  const refresh = invoke(s, "search.refreshStaleDocumentIndexes")
    .then(
      () => undefined,
      (error: unknown) => {
        appLogger.error("Refreshing stale search indexes failed", {
          spaceId: s.spaceId,
          error,
        });
      },
    )
    .finally(() => staleIndexRefreshes.delete(s.spaceId));
  staleIndexRefreshes.set(s.spaceId, refresh);
}
