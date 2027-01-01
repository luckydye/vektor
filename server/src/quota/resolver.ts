import { and, eq, or, type SQL } from "drizzle-orm";
import { Permission } from "#acl/permissions.ts";
import { listSpaceRoles } from "#acl/spaceRoles.ts";
import { getUserGroups } from "#acl/userGroups.ts";
import type { Database } from "#db/client/connection.ts";
import { inList, many } from "#db/client/query.ts";
import { quotaPolicy } from "#db/schema/quota.ts";
import { getSpaceDatabaseRecord } from "#db/spaceIndex.ts";
import { appLogger } from "#observability/logger.ts";
import type { Services } from "#services/services.ts";
import { requestScope } from "#utils/requestScope.ts";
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
  /** The highest limit the space owner may set, when capped by policy or instance settings. */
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

interface PolicyTarget {
  userIds: readonly string[];
  groups: readonly string[];
}

async function policyRows(
  authDb: Database,
  keys: readonly string[],
  target: PolicyTarget,
): Promise<QuotaPolicyRow[]> {
  if (keys.length === 0) return [];
  const subjectClauses: SQL[] = [];
  if (target.userIds.length > 0) {
    subjectClauses.push(
      and(
        eq(quotaPolicy.scope, "user"),
        inList(quotaPolicy.subjectId, [...target.userIds]),
      )!,
    );
  }
  if (target.groups.length > 0) {
    subjectClauses.push(
      and(
        eq(quotaPolicy.scope, "group"),
        inList(quotaPolicy.subjectId, [...target.groups]),
      )!,
    );
  }
  if (subjectClauses.length === 0) return [];
  return many(
    authDb
      .select()
      .from(quotaPolicy)
      .where(and(inList(quotaPolicy.quotaKey, [...keys]), or(...subjectClauses))),
  );
}

function mostGenerousLimit(
  rows: readonly QuotaPolicyRow[],
  scope: "group" | "user",
  key: string,
): number | null | undefined {
  let chosen: number | null | undefined;
  for (const row of rows) {
    if (row.scope !== scope || row.quotaKey !== key) continue;
    if (row.limit === null) {
      chosen = null;
    } else if (chosen === undefined || (chosen !== null && row.limit > chosen)) {
      chosen = row.limit;
    }
  }
  return chosen;
}

function resolveOne(
  definition: QuotaDefinition,
  rows: readonly QuotaPolicyRow[],
  preferences?: Record<string, string>,
): ResolvedQuota {
  let limit = definition.defaultLimit;
  let source: LimitSource = "default";
  let override: number | null = null;
  let cap: number | null | undefined;

  const env = readEnv(definition);
  if (env) {
    limit = env.value;
    source = "env";
    if (env.cap !== undefined) {
      cap = env.cap;
    }
  }

  const fromGroup = mostGenerousLimit(rows, "group", definition.key);
  if (fromGroup !== undefined) {
    limit = applyCap(fromGroup, cap);
    source = "group";
  }

  const fromUser = mostGenerousLimit(rows, "user", definition.key);
  if (fromUser !== undefined) {
    limit = applyCap(fromUser, cap);
    source = "user";
  }

  const maxLimit = limit;

  if (definition.scope === "space" && preferences) {
    const prefKey = quotaPreferenceKey(definition.key);
    const raw = preferences[prefKey];
    const preference = parseQuotaPreference(definition.key, raw);
    if (preference !== undefined) {
      override = preference;
      limit = applyCap(preference, maxLimit);
      if (maxLimit === null || preference <= maxLimit) {
        source = "space";
      }
    } else if (raw !== undefined && raw !== "") {
      appLogger.warn("Ignoring invalid stored quota preference", {
        key: prefKey,
        raw,
      });
    }
  }

  return { key: definition.key, definition, limit, source, maxLimit, override };
}

async function resolveSpaceQuotasFor(
  services: QuotaAccess,
  ownerUserIds: readonly string[],
  ownerGroupIds: readonly string[],
  preferences: Record<string, string>,
): Promise<SpaceQuotaResolution> {
  const userGroupLists = await Promise.all(
    ownerUserIds.map((userId) =>
      requestScope.memoize(`quota:groups:${userId}`, () =>
        getUserGroups(services.identity, userId),
      ),
    ),
  );
  const groups = [...new Set([...ownerGroupIds, ...userGroupLists.flat()])];
  const keys = spaceQuotaDefinitions.map((definition) => definition.key);
  const rows = await policyRows(services.authDb, keys, {
    userIds: ownerUserIds,
    groups,
  });
  const resolutions = spaceQuotaDefinitions.map((definition) =>
    resolveOne(definition, rows, preferences),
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
    const [record, roles] = await Promise.all([
      getSpaceDatabaseRecord(services.authDb, spaceId),
      listSpaceRoles(services.authDb, spaceId),
    ]);
    if (!record) return null;
    const ownerUserIds: string[] = [];
    const ownerGroupIds: string[] = [];
    for (const role of roles) {
      if (role.permission !== Permission.OWNER) continue;
      if (role.userId) ownerUserIds.push(role.userId);
      if (role.groupId) ownerGroupIds.push(role.groupId);
    }
    if (ownerUserIds.length === 0 && ownerGroupIds.length === 0 && record.createdBy) {
      ownerUserIds.push(record.createdBy);
    }
    return resolveSpaceQuotasFor(
      services,
      [...new Set(ownerUserIds)],
      [...new Set(ownerGroupIds)],
      record.preferences ?? {},
    );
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
  return resolveSpaceQuotasFor(services, [input.createdBy], [], input.preferences);
}

export async function resolveUserQuota(
  authDb: Database,
  key: QuotaKey,
  target: { userId: string; groups: readonly string[] },
): Promise<ResolvedQuota> {
  const definition = quotaDefinitions[key];
  const rows = await policyRows(authDb, [key], {
    userIds: [target.userId],
    groups: target.groups,
  });
  return resolveOne(definition, rows);
}

export function quotaPreferenceCapError(
  resolutions: readonly ResolvedQuota[],
  preferences: Record<string, string> | undefined,
): string | null {
  if (!preferences) return null;
  const byPrefKey = new Map(
    resolutions.map((resolution) => [quotaPreferenceKey(resolution.key), resolution]),
  );
  for (const [prefKey, raw] of Object.entries(preferences)) {
    if (raw === "") continue;
    const resolution = byPrefKey.get(prefKey);
    if (!resolution || resolution.maxLimit === null) continue;
    const value = Number(raw);
    if (Number.isSafeInteger(value) && value > resolution.maxLimit) {
      return `${prefKey} cannot exceed ${resolution.maxLimit}`;
    }
  }
  return null;
}

export function forgetSpaceQuotas(spaceId?: string): void {
  if (spaceId) requestScope.forget(`quota:space:${spaceId}`);
  else requestScope.forgetPrefix("quota:space:");
}
