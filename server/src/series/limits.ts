import { config, positiveIntSetting } from "#config";

export function seriesLimits() {
  const env = config();
  return {
    windowSeconds: positiveIntSetting(
      "VEKTOR_SERIES_WINDOW_SECONDS",
      env.SERIES_WINDOW_SECONDS,
      3600,
    ),
    maxBatch: positiveIntSetting("VEKTOR_SERIES_MAX_BATCH", env.SERIES_MAX_BATCH, 1000),
    compactAfterSegments: positiveIntSetting(
      "VEKTOR_SERIES_COMPACT_AFTER_SEGMENTS",
      env.SERIES_COMPACT_AFTER_SEGMENTS,
      20,
    ),
    maxFutureMs:
      positiveIntSetting(
        "VEKTOR_SERIES_MAX_FUTURE_SECONDS",
        env.SERIES_MAX_FUTURE_SECONDS,
        300,
      ) * 1000,
    cacheBytes: positiveIntSetting(
      "VEKTOR_SERIES_CACHE_BYTES",
      env.SERIES_CACHE_BYTES,
      64 * 1024 * 1024,
    ),
    maxScanPoints: positiveIntSetting(
      "VEKTOR_SERIES_MAX_SCAN_POINTS",
      env.SERIES_MAX_SCAN_POINTS,
      5_000_000,
    ),
    maxBuckets: positiveIntSetting(
      "VEKTOR_SERIES_MAX_BUCKETS",
      env.SERIES_MAX_BUCKETS,
      10_000,
    ),
    maxGroups: positiveIntSetting(
      "VEKTOR_SERIES_MAX_GROUPS",
      env.SERIES_MAX_GROUPS,
      1000,
    ),
    maxColumnValues: positiveIntSetting(
      "VEKTOR_SERIES_MAX_COLUMN_VALUES",
      env.SERIES_MAX_COLUMN_VALUES,
      256,
    ),
  };
}

export class SeriesInputError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 | 409 | 422 = 400,
  ) {
    super(message);
    this.name = "SeriesInputError";
  }
}

const UNPROCESSABLE_PATTERNS = [
  /^The range spans \d+ windows;/,
  /^The query spans \d+ buckets;/,
  /^The query would scan \d+ points;/,
  /^The query has more than \d+ groups$/,
];

export function toSeriesInputError(error: unknown): never {
  if (error instanceof SeriesInputError) throw error;
  const raw = error instanceof Error ? error.message : String(error);
  if (raw.startsWith("not found: ")) {
    throw new SeriesInputError(raw.slice("not found: ".length), 404);
  }
  if (raw.startsWith("conflict: ")) {
    throw new SeriesInputError(raw.slice("conflict: ".length), 409);
  }
  if (raw.startsWith("invalid: ")) {
    const message = raw.slice("invalid: ".length);
    const status = UNPROCESSABLE_PATTERNS.some((p) => p.test(message)) ? 422 : 400;
    throw new SeriesInputError(message, status);
  }
  throw error;
}
