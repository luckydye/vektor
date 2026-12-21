import { invoke } from "#core/client.ts";
import type { SpaceStore } from "#db/client/store.ts";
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
  store: SpaceStore,
  name: string,
  query: unknown,
  options: { prune?: boolean } = {},
): Promise<SeriesQueryResult> {
  try {
    return await invoke<SeriesQueryResult>(store, "series.query", {
      name,
      query,
      prune: options.prune ?? true,
    });
  } catch (error) {
    toSeriesInputError(error);
  }
}
