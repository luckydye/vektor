/**
 * The series catalog: declaration, mutation and the append accounting the
 * object store reports back. The rows and compaction claims live in the core.
 */

import { invoke } from "#core/client.ts";
import type { SpaceStore } from "#db/client/store.ts";
import type { SeriesRow } from "#db/schema/space.ts";
import { SeriesInputError, seriesLimits } from "./limits.ts";

export type { SeriesRow };

export const seriesKinds = ["gps", "log", "metric"] as const;
export type SeriesKind = (typeof seriesKinds)[number];

export interface SeriesDeclaration {
  name: string;
  kind: SeriesKind;
  documentId: string | null;
  windowSeconds?: number;
  retentionDays?: number | null;
  compactAfterSegments?: number;
  createdBy: string;
}

export interface SeriesPatch {
  retentionDays?: number | null;
  compactAfterSegments?: number;
}

const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$/;

export function seriesPrefix(id: string): string {
  return `series/${id}/`;
}

type CoreSeriesRow = Omit<SeriesRow, "createdAt" | "updatedAt"> & {
  createdAt: number;
  updatedAt: number;
};

function toSeriesRow(row: CoreSeriesRow): SeriesRow {
  return {
    ...row,
    createdAt: new Date(row.createdAt * 1000),
    updatedAt: new Date(row.updatedAt * 1000),
  };
}

function assertPositiveInt(value: unknown, what: string): asserts value is number {
  if (!Number.isSafeInteger(value) || (value as number) <= 0) {
    throw new SeriesInputError(`${what} must be a positive integer`);
  }
}

function assertPatch(patch: SeriesPatch): void {
  if (patch.retentionDays !== undefined && patch.retentionDays !== null) {
    assertPositiveInt(patch.retentionDays, "retentionDays");
  }
  if (patch.compactAfterSegments !== undefined) {
    assertPositiveInt(patch.compactAfterSegments, "compactAfterSegments");
  }
}

export async function getSeries(
  store: SpaceStore,
  name: string,
): Promise<SeriesRow | undefined> {
  const row = await invoke<CoreSeriesRow | null>(store, "series.get", { name });
  return row ? toSeriesRow(row) : undefined;
}

/** The series named `name`; a name with no row is refused. */
export async function requireSeries(store: SpaceStore, name: string): Promise<SeriesRow> {
  try {
    const row = await invoke<CoreSeriesRow>(store, "series.require", { name });
    return toSeriesRow(row);
  } catch {
    throw new SeriesInputError(`Series "${name}" is not declared`, 404);
  }
}

export async function listSeries(store: SpaceStore): Promise<SeriesRow[]> {
  const rows = await invoke<CoreSeriesRow[]>(store, "series.list");
  return rows.map(toSeriesRow);
}

/**
 * Declare a series, or return the existing one when it matches. A redeclaration
 * that changes what the stored layout depends on is a conflict.
 */
export async function declareSeries(
  store: SpaceStore,
  declaration: SeriesDeclaration,
): Promise<{ series: SeriesRow; created: boolean }> {
  if (!NAME_PATTERN.test(declaration.name)) {
    throw new SeriesInputError(
      "Series names are 1-128 letters, digits, ':', '.', '_' or '-', starting alphanumeric",
    );
  }
  if (!seriesKinds.includes(declaration.kind)) {
    throw new SeriesInputError(`kind must be one of ${seriesKinds.join(", ")}`);
  }
  const limits = seriesLimits();
  const windowSeconds = declaration.windowSeconds ?? limits.windowSeconds;
  assertPositiveInt(windowSeconds, "windowSeconds");
  assertPatch(declaration);

  try {
    const result = await invoke<{ series: CoreSeriesRow; created: boolean }>(
      store,
      "series.declare",
      {
        name: declaration.name,
        kind: declaration.kind,
        documentId: declaration.documentId,
        windowSeconds: declaration.windowSeconds,
        retentionDays: declaration.retentionDays,
        compactAfterSegments: declaration.compactAfterSegments,
      },
      { userId: declaration.createdBy },
    );
    return { series: toSeriesRow(result.series), created: result.created };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new SeriesInputError(
      message.replace(/^conflict: /, "").replace(/^invalid: /, ""),
      message.startsWith("conflict") ? 409 : 400,
    );
  }
}

export async function patchSeries(
  store: SpaceStore,
  name: string,
  patch: SeriesPatch,
): Promise<SeriesRow> {
  assertPatch(patch);
  const row = await invoke<CoreSeriesRow | null>(store, "series.patch", {
    name,
    retentionDays: patch.retentionDays,
    compactAfterSegments: patch.compactAfterSegments,
  });
  if (!row) throw new SeriesInputError(`Series "${name}" is not declared`, 404);
  return toSeriesRow(row);
}

export async function deleteSeries(store: SpaceStore, name: string): Promise<boolean> {
  return invoke<boolean>(store, "series.delete", { name });
}

/** Account for segments the object store just accepted. */
export async function recordAppend(
  store: SpaceStore,
  seriesId: string,
  windows: number[],
  points: number,
  bytes: number,
): Promise<void> {
  await invoke(store, "series.recordAppend", { seriesId, windows, points, bytes });
}
