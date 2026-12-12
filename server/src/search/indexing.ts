import { invoke } from "#core/client.ts";
import type { SpaceStore } from "#db/client/store.ts";
import {
  readDocumentIndexSource,
  readDocumentType,
  readIndexableDocumentIds,
} from "#db/space/search.ts";
import { appLogger } from "#observability/logger.ts";
import {
  buildDocumentSearchText,
  embedText,
  serializeEmbedding,
} from "#search/embedding.ts";

const contentIndexedDocumentTypes = new Set(["document", "record"]);

function contentIsIndexed(type: string | null): boolean {
  return type === null || contentIndexedDocumentTypes.has(type);
}

export async function updateDocumentEmbedding(
  s: SpaceStore,
  documentId: string,
): Promise<void> {
  const meta = await readDocumentType(s, documentId);

  if (!meta) {
    return;
  }

  const source = await readDocumentIndexSource(s, documentId, {
    includeContent: contentIsIndexed(meta.type),
  });

  if (!source) {
    return;
  }

  const fileText = source.files
    .map((f) =>
      f.extractedText
        ? `[${f.originalName ?? f.path}]\n${f.extractedText}`
        : `[${f.originalName ?? f.path}]`,
    )
    .join("\n\n");

  const properties = Object.fromEntries(
    source.properties.map((item) => [item.key, item.value]),
  );
  const searchText = buildDocumentSearchText(
    source.content,
    properties,
    fileText || undefined,
  );

  await invoke(s, "search.writeDocumentIndex", {
    id: documentId,
    index: {
      searchText,
      searchEmbedding: serializeEmbedding(await embedText(s.platform, searchText)),
      searchEmbeddingModel: s.platform.embedder.model,
      searchUpdatedAt: new Date(),
    },
  });
}

export async function rebuildSearchIndex(s: SpaceStore): Promise<void> {
  for (const documentId of await readIndexableDocumentIds(s)) {
    await updateDocumentEmbedding(s, documentId);
  }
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
