import { invoke } from "#core/client.ts";
import type { Platform } from "#platform/platform.ts";
import type { SeriesValue } from "./format.ts";
import { toSeriesInputError } from "./limits.ts";
import type { PruneReason, SeriesPredicate } from "./predicates.ts";

export interface SeriesQuery {
  from: number;
  to: number;
  where?: SeriesPredicate[];
  every?: number;
  groupBy?: { column: string };
  select: SeriesAggregate[];
}

type SeriesAggregate =
  | { fn: "count" }
  | { fn: "sum" | "avg" | "min" | "max" | "first" | "last"; column: string };

export interface SeriesQueryRow {
  bucket: number;
  group?: SeriesValue;
  values: SeriesValue[];
}

export interface SeriesQueryResult {
  rows: SeriesQueryRow[];
  scanned: {
    objects: number;
    prunedObjects: number;
    points: number;
    source: "raw";
    prunedBy: Partial<Record<PruneReason, number>>;
    scannedFor: number;
  };
}

export async function querySeries(
  platform: Platform,
  spaceId: string,
  name: string,
  query: unknown,
  options: { prune?: boolean } = {},
): Promise<SeriesQueryResult> {
  try {
    return await invoke(spaceId, "series.query", {
      name,
      query,
      prune: options.prune ?? true,
    });
  } catch (error) {
    toSeriesInputError(error);
  }
}
