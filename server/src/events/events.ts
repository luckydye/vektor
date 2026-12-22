import { invoke } from "#core/client.ts";
import { toSeriesInputError } from "#series/limits.ts";

export async function ingestPoints(
  spaceId: string,
  name: string,
  points: unknown[],
): Promise<{ latestTs: number; count: number }> {
  try {
    return await invoke(spaceId, "series.ingest", {
      name,
      points,
    });
  } catch (error) {
    toSeriesInputError(error);
  }
}
