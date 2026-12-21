import { invoke } from "#core/client.ts";
import type { SpaceStore } from "#db/client/store.ts";
import type { SeriesRow } from "#core/rows.ts";
import type { SeriesPoint } from "./format.ts";
import { toSeriesInputError } from "./limits.ts";
import type { SeriesPredicate } from "./predicates.ts";

export function windowMs(row: SeriesRow): number {
  return row.windowSeconds * 1000;
}

export function windowOf(row: SeriesRow, ts: number): number {
  return Math.floor(ts / windowMs(row)) * windowMs(row);
}

export interface ReadSeriesPointsOptions {
  from: number | undefined;
  to: number | undefined;
  where?: SeriesPredicate[] | unknown;
  filter?: string;
  limit?: number;
  cursor?: string;
  order?: "asc" | "desc";
}

export interface ReadSeriesPointsResult {
  points: SeriesPoint[];
  nextCursor: string | null;
}

export async function readSeriesPoints(
  store: SpaceStore,
  name: string,
  options: ReadSeriesPointsOptions,
): Promise<ReadSeriesPointsResult> {
  try {
    return await invoke<ReadSeriesPointsResult>(store, "series.readPoints", {
      name,
      from: options.from,
      to: options.to,
      where: options.where,
      filter: options.filter,
      limit: options.limit,
      cursor: options.cursor,
      order: options.order,
    });
  } catch (error) {
    toSeriesInputError(error);
  }
}
