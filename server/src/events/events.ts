import { invoke } from "#core/client.ts";
import type { SpaceStore } from "#db/client/store.ts";
import { toSeriesInputError } from "#series/limits.ts";

export async function ingestPoints(
  store: SpaceStore,
  name: string,
  points: unknown[],
): Promise<{ latestTs: number; count: number }> {
  try {
    return await invoke<{ latestTs: number; count: number }>(store, "series.ingest", {
      name,
      points,
    });
  } catch (error) {
    toSeriesInputError(error);
  }
}
