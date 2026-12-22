import { invoke } from "#core/client.ts";
import type { SeriesRow } from "#core/types.ts";
import type { Platform } from "#platform/platform.ts";
import { SeriesInputError, seriesLimits } from "./limits.ts";

const seriesKinds = ["gps", "log", "metric"] as const;
export type SeriesKind = (typeof seriesKinds)[number];

interface SeriesDeclaration {
  name: string;
  kind: SeriesKind;
  documentId: string | null;
  windowSeconds?: number;
  retentionDays?: number | null;
  compactAfterSegments?: number;
  createdBy: string;
}

interface SeriesPatch {
  retentionDays?: number | null;
  compactAfterSegments?: number;
}

const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$/;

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

export async function requireSeries(
  platform: Platform,
  spaceId: string,
  name: string,
): Promise<SeriesRow> {
  const row = await invoke(spaceId, "series.get", { name });
  if (!row) throw new SeriesInputError(`Series "${name}" is not declared`, 404);
  return row;
}

export async function declareSeries(
  platform: Platform,
  spaceId: string,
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
    return await invoke(
      spaceId,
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
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new SeriesInputError(
      message.replace(/^conflict: /, "").replace(/^invalid: /, ""),
      message.startsWith("conflict") ? 409 : 400,
    );
  }
}

export async function patchSeries(
  platform: Platform,
  spaceId: string,
  name: string,
  patch: SeriesPatch,
): Promise<SeriesRow> {
  assertPatch(patch);
  const row = await invoke(spaceId, "series.patch", { name, ...patch });
  if (!row) throw new SeriesInputError(`Series "${name}" is not declared`, 404);
  return row;
}
