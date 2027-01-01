import { getUserGroups } from "#acl/userGroups.ts";
import type { Database } from "#db/client/connection.ts";
import { quotaPolicy } from "#db/schema/quota.ts";
import { getSpaceDatabaseRecord } from "#db/spaceIndex.ts";
import type { Services } from "#services/services.ts";
import { requestScope } from "#utils/requestScope.ts";
import { inList, many } from "#db/client/query.ts";
import {
  parseQuotaPreference,
  type QuotaDefinition,
  type QuotaKey,
  quotaDefinitions,
  quotaPreferenceKey,
  spaceQuotaDefinitions,
} from "./registry.ts";

export type LimitSource = "default" | "env" | "group" | "user" | "space";

export interface ResolvedQuota {
  key: QuotaKey;
  definition: QuotaDefinition;
  limit: number | null;
  source: LimitSource;
  /** The instance environment cap, when there is one. */
  maxLimit: number | null;
  /** The space preference set by the owner, before capping. */
  override: number | null;
}

export interface SpaceQuotaResolution {
  resolutions: ResolvedQuota[];
  limits: Record<string, number | null>;
}

type QuotaPolicyRow = typeof quotaPolicy.$inferSelect;

type QuotaAccess = Pick<Services, "authDb" | "identity">;

function readEnv(
  definition: QuotaDefinition,
): { value: number | null; cap?: number | null } | undefined {
  if (!definition.env) return undefined;
  const raw = process.env[definition.env.variable];
  if (raw === undefined) return undefined;
  const value = definition.env.parse(raw);
  if (value === undefined) return undefined;
  return { value, cap: definition.env.cap ? value : undefined };
}

function applyCap(limit: number | null, cap: number | null | undefined): number | null {
  if (cap === undefined || cap === null) return limit;
  return limit === null ? cap : Math.min(limit, cap);
}

async function policyRows(
  authDb: Database,
  keys: readonly string[],
  target: { userId: string | null; groups: readonly string[] },
): Promise<QuotaPolicyRow[]> {
  if (keys.length === 0) return [];
  if (!target.userId && target.groups.length === 0) return [];
  const rows = await many(
    authDb
      .select()
      .from(quotaPolicy)
      .where(inList(quotaPolicy.quotaKey, [...keys])),
  );
  return rows.filter((row) =>
    row.scope === "user"
      ? row.subjectId === target.userId
      : target.groups.includes(row.subjectId),
  );
}

function groupLimit(
  rows: readonly QuotaPolicyRow[],
  key: string,
): number | null | undefined {
  let chosen: number | null | undefined;
  for (const row of rows) {
    if (row.scope !== "group" || row.quotaKey !== key) continue;
    if (row.limit === null) {
      chosen = null;
    } else if (chosen === undefined || (chosen !== null && row.limit > chosen)) {
      chosen = row.limit;
    }
  }
  return chosen;
}

function userLimit(
  rows: readonly QuotaPolicyRow[],
  key: string,
  userId: string | null,
): number | null | undefined {
  if (!userId) return undefined;
  const row = rows.find(
    (entry) =>
      entry.scope === "user" && entry.subjectId === userId && entry.quotaKey === key,
  );
  return row ? row.limit : undefined;
}

function resolveOne(
  definition: QuotaDefinition,
  rows: readonly QuotaPolicyRow[],
  target: { userId: string | null; groups: readonly string[] },
  preferences?: Record<string, string>,
): ResolvedQuota {
  let limit = definition.defaultLimit;
  let source: LimitSource = "default";
  let maxLimit: number | null = null;
  let override: number | null = null;
  let cap: number | null | undefined;

  const env = readEnv(definition);
  if (env) {
    limit = env.value;
    source = "env";
    if (env.cap !== undefined) {
      cap = env.cap;
      maxLimit = env.cap;
    }
  }

  const fromGroup = groupLimit(rows, definition.key);
  if (fromGroup !== undefined) {
    limit = applyCap(fromGroup, cap);
    source = "group";
  }

  const fromUser = userLimit(rows, definition.key, target.userId);
  if (fromUser !== undefined) {
    limit = applyCap(fromUser, cap);
    source = "user";
  }

  if (definition.scope === "space" && preferences) {
    const raw = preferences[quotaPreferenceKey(definition.key)];
    const preference = parseQuotaPreference(definition.key, raw);
    if (preference !== undefined) {
      override = preference;
      limit = applyCap(preference, cap);
      source = "space";
    }
  }

  return { key: definition.key, definition, limit, source, maxLimit, override };
}

async function resolveSpaceQuotasFor(
  services: QuotaAccess,
  createdBy: string | null,
  preferences: Record<string, string>,
): Promise<SpaceQuotaResolution> {
  const groups = createdBy
    ? await requestScope.memoize(`quota:groups:${createdBy}`, () =>
        getUserGroups(services.identity, createdBy),
      )
    : [];
  const keys = spaceQuotaDefinitions.map((definition) => definition.key);
  const rows = await policyRows(services.authDb, keys, {
    userId: createdBy,
    groups,
  });
  const resolutions = spaceQuotaDefinitions.map((definition) =>
    resolveOne(definition, rows, { userId: createdBy, groups }, preferences),
  );
  const limits = Object.fromEntries(
    resolutions.map((resolution) => [resolution.key, resolution.limit]),
  );
  return { resolutions, limits };
}

async function resolveExistingSpaceQuotas(
  services: QuotaAccess,
  spaceId: string,
): Promise<SpaceQuotaResolution | null> {
  return requestScope.memoize(`quota:space:${spaceId}`, async () => {
    const record = await getSpaceDatabaseRecord(services.authDb, spaceId);
    if (!record) return null;
    return resolveSpaceQuotasFor(services, record.createdBy, record.preferences ?? {});
  });
}

export async function resolveSpaceQuotas(
  services: QuotaAccess,
  spaceId: string,
): Promise<SpaceQuotaResolution> {
  const resolution = await resolveExistingSpaceQuotas(services, spaceId);
  if (!resolution) throw new Error(`Space index record not found: ${spaceId}`);
  return resolution;
}

export async function resolveSpaceLimits(
  services: QuotaAccess,
  spaceId: string,
): Promise<Record<string, number | null> | null> {
  const resolution = await resolveExistingSpaceQuotas(services, spaceId);
  return resolution ? resolution.limits : null;
}

export function resolveNewSpaceQuotas(
  services: QuotaAccess,
  input: { spaceId: string; createdBy: string; preferences: Record<string, string> },
): Promise<SpaceQuotaResolution> {
  return resolveSpaceQuotasFor(services, input.createdBy, input.preferences);
}

export async function resolveUserQuota(
  authDb: Database,
  key: QuotaKey,
  target: { userId: string; groups: readonly string[] },
): Promise<ResolvedQuota> {
  const definition = quotaDefinitions[key];
  const rows = await policyRows(authDb, [key], target);
  return resolveOne(definition, rows, target);
}

export function forgetSpaceQuotas(spaceId?: string): void {
  if (spaceId) requestScope.forget(`quota:space:${spaceId}`);
  else requestScope.forgetPrefix("quota:space:");
}
