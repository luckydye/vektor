import { canView } from "#acl/permissions.ts";
import { openSpaceStore } from "#db/client/store.ts";
import {
  type PropertyFilter,
  type SearchResult,
  searchDocuments,
} from "#db/space/search.ts";
import { listUserSpaces, type Space } from "#db/space/spaces.ts";
import { appLogger } from "#observability/logger.ts";
import type { Platform } from "#platform/platform.ts";
import { embedSearchQuery } from "#search/embedding.ts";

const MAX_RESULTS = 5;
const MAX_PER_SPACE = 2;
const SPACE_CONCURRENCY = 4;

export type CrossSpaceSearchResult = SearchResult & {
  spaceId: string;
  spaceName: string;
  spaceSlug: string;
};

export interface CrossSpaceSearchOptions {
  excludeSpaceId?: string;
  filters?: PropertyFilter[];
}

async function searchSpace(
  platform: Platform,
  space: Space,
  query: string,
  queryEmbedding: number[] | null,
  filters: PropertyFilter[],
): Promise<CrossSpaceSearchResult[]> {
  const store = await openSpaceStore(platform, space.id);
  const { results } = await searchDocuments(store, null, query, {
    limit: MAX_PER_SPACE,
    filters,
    strict: true,
    queryEmbedding,
  });

  return results.map((result) => ({
    ...result,
    spaceId: space.id,
    spaceName: space.name,
    spaceSlug: space.slug,
  }));
}

export async function searchOtherSpaces(
  platform: Platform,
  userId: string,
  query: string,
  options: CrossSpaceSearchOptions = {},
): Promise<CrossSpaceSearchResult[]> {
  if (!query.trim()) return [];

  const spaces = (await listUserSpaces(platform, userId)).filter(
    (space) => space.id !== options.excludeSpaceId && canView(space.userRole),
  );
  if (spaces.length === 0) return [];

  const queryEmbedding = await embedSearchQuery(platform, query);

  const found: CrossSpaceSearchResult[] = [];
  let nextSpace = 0;

  const searchNextSpace = async (): Promise<void> => {
    while (nextSpace < spaces.length) {
      const space = spaces[nextSpace++];
      try {
        found.push(
          ...(await searchSpace(
            platform,
            space,
            query,
            queryEmbedding,
            options.filters ?? [],
          )),
        );
      } catch (error) {
        appLogger.warn("Cross-space search skipped a space", {
          error,
          spaceId: space.id,
        });
      }
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(SPACE_CONCURRENCY, spaces.length) }, searchNextSpace),
  );

  return found.sort((left, right) => left.rank - right.rank).slice(0, MAX_RESULTS);
}
