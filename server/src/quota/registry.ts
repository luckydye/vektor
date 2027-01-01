export const quotaKeys = {
  aiWeeklyTokens: "space.ai.weekly_tokens",
  storageBytes: "space.storage.bytes",
  documentsCount: "space.documents.count",
  revisionsCount: "space.revisions.count",
  extensionsCount: "space.extensions.count",
  seriesBytes: "space.series.bytes",
  userSpacesCount: "user.spaces.count",
} as const;

export type QuotaKey = (typeof quotaKeys)[keyof typeof quotaKeys];
export type QuotaScope = "space" | "user";
export type QuotaUnit = "tokens" | "bytes" | "count";
export type QuotaPeriod = "week";

export interface QuotaEnv {
  readonly variable: string;
  /** A cap cannot be raised by a lower override. */
  readonly cap: boolean;
  /** `undefined` leaves the setting unset; `null` means uncapped. */
  readonly parse: (raw: string) => number | null | undefined;
}

export interface QuotaDefinition {
  readonly key: QuotaKey;
  readonly scope: QuotaScope;
  readonly title: string;
  readonly description: string;
  readonly unit: QuotaUnit;
  readonly period: QuotaPeriod | null;
  readonly defaultLimit: number | null;
  readonly env: QuotaEnv | null;
  readonly ownerSettable: boolean;
}

function positiveEnv(variable: string): QuotaEnv {
  return {
    variable,
    cap: true,
    parse(raw) {
      if (raw.trim() === "") return undefined;
      const value = Number(raw);
      if (!Number.isSafeInteger(value) || value < 1) {
        throw new Error(`${variable} must be a positive integer.`);
      }
      return value;
    },
  };
}

const maxSpacesEnv: QuotaEnv = {
  variable: "VEKTOR_MAX_SPACES_PER_USER",
  cap: true,
  parse(raw) {
    const configured = raw.trim();
    if (!configured || !/^\d+$/.test(configured)) return undefined;
    const value = Number.parseInt(configured, 10);
    return value === 0 ? null : value;
  },
};

export const quotaDefinitions: Record<QuotaKey, QuotaDefinition> = {
  [quotaKeys.aiWeeklyTokens]: {
    key: quotaKeys.aiWeeklyTokens,
    scope: "space",
    title: "Weekly AI tokens",
    description:
      "Estimated model tokens the space can use each UTC week. Agents pause until Monday when it runs out.",
    unit: "tokens",
    period: "week",
    defaultLimit: null,
    env: positiveEnv("VEKTOR_AI_WEEKLY_MAX_TOKENS"),
    ownerSettable: true,
  },
  [quotaKeys.storageBytes]: {
    key: quotaKeys.storageBytes,
    scope: "space",
    title: "File storage",
    description: "Total size of files uploaded to the space.",
    unit: "bytes",
    period: null,
    defaultLimit: null,
    env: positiveEnv("VEKTOR_QUOTA_SPACE_STORAGE_BYTES"),
    ownerSettable: true,
  },
  [quotaKeys.documentsCount]: {
    key: quotaKeys.documentsCount,
    scope: "space",
    title: "Documents",
    description: "Documents in the space, including archived ones.",
    unit: "count",
    period: null,
    defaultLimit: null,
    env: positiveEnv("VEKTOR_QUOTA_SPACE_DOCUMENTS_COUNT"),
    ownerSettable: true,
  },
  [quotaKeys.revisionsCount]: {
    key: quotaKeys.revisionsCount,
    scope: "space",
    title: "Revisions",
    description: "Saved revisions across the space's documents.",
    unit: "count",
    period: null,
    defaultLimit: null,
    env: positiveEnv("VEKTOR_QUOTA_SPACE_REVISIONS_COUNT"),
    ownerSettable: true,
  },
  [quotaKeys.extensionsCount]: {
    key: quotaKeys.extensionsCount,
    scope: "space",
    title: "Extensions",
    description: "Extensions installed in the space.",
    unit: "count",
    period: null,
    defaultLimit: null,
    env: positiveEnv("VEKTOR_QUOTA_SPACE_EXTENSIONS_COUNT"),
    ownerSettable: true,
  },
  [quotaKeys.seriesBytes]: {
    key: quotaKeys.seriesBytes,
    scope: "space",
    title: "Time-series storage",
    description: "Bytes kept in the space's time-series segments.",
    unit: "bytes",
    period: null,
    defaultLimit: null,
    env: positiveEnv("VEKTOR_QUOTA_SPACE_SERIES_BYTES"),
    ownerSettable: true,
  },
  [quotaKeys.userSpacesCount]: {
    key: quotaKeys.userSpacesCount,
    scope: "user",
    title: "Spaces",
    description: "Spaces each person can create.",
    unit: "count",
    period: null,
    defaultLimit: 50,
    env: maxSpacesEnv,
    ownerSettable: false,
  },
};

export const spaceQuotaDefinitions: readonly QuotaDefinition[] = Object.values(
  quotaDefinitions,
).filter((definition) => definition.scope === "space");

export function quotaDefinition(key: string): QuotaDefinition | undefined {
  return Object.hasOwn(quotaDefinitions, key)
    ? quotaDefinitions[key as QuotaKey]
    : undefined;
}

export function quotaPreferenceKey(key: QuotaKey): string {
  return `quota:${key}`;
}

export function parseQuotaPreference(
  key: QuotaKey,
  raw: string | undefined,
): number | undefined {
  if (raw === undefined || raw === "") return undefined;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${quotaPreferenceKey(key)} must be a positive integer`);
  }
  return value;
}
