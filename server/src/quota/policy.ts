import { GROUP_NAME_PATTERN, PUBLIC_GROUP } from "@vektorapp/identity/groups";
import { and, eq, type SQL } from "drizzle-orm";
import type { Database } from "#db/client/connection.ts";
import { many } from "#db/client/query.ts";
import { quotaPolicy } from "#db/schema/quota.ts";
import { type QuotaKey, quotaDefinition } from "./registry.ts";
import { forgetSpaceQuotas } from "./resolver.ts";

export type QuotaPolicyScope = "group" | "user";

export interface QuotaPolicyEntry {
  scope: QuotaPolicyScope;
  subjectId: string;
  quotaKey: QuotaKey;
  limit: number | null;
  updatedAt: string;
}

export class QuotaPolicyValidationError extends Error {}

export function parsePolicyScope(raw: string): QuotaPolicyScope {
  if (raw === "group" || raw === "user") return raw;
  throw new QuotaPolicyValidationError('scope must be "group" or "user"');
}

export function validatePolicySubject(scope: QuotaPolicyScope, raw: string): string {
  const subjectId = raw.trim();
  if (!subjectId) {
    throw new QuotaPolicyValidationError("subjectId is required");
  }
  if (
    scope === "group" &&
    subjectId !== PUBLIC_GROUP &&
    !GROUP_NAME_PATTERN.test(subjectId)
  ) {
    throw new QuotaPolicyValidationError(`Invalid group name "${subjectId}"`);
  }
  return subjectId;
}

export function validatePolicyLimits(
  raw: unknown,
): Array<{ quotaKey: QuotaKey; limit: number | null }> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new QuotaPolicyValidationError("limits must be an object");
  }
  const entries = Object.entries(raw as Record<string, unknown>);
  const validated: Array<{ quotaKey: QuotaKey; limit: number | null }> = [];
  for (const [key, value] of entries) {
    const definition = quotaDefinition(key);
    if (!definition) {
      throw new QuotaPolicyValidationError(`Unknown quota key "${key}"`);
    }
    if (value === null) {
      validated.push({ quotaKey: definition.key, limit: null });
      continue;
    }
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
      throw new QuotaPolicyValidationError(`${key} must be a positive integer or null`);
    }
    validated.push({ quotaKey: definition.key, limit: value });
  }
  return validated;
}

function toEntry(row: typeof quotaPolicy.$inferSelect): QuotaPolicyEntry {
  return {
    scope: row.scope,
    subjectId: row.subjectId,
    quotaKey: row.quotaKey as QuotaKey,
    limit: row.limit,
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function listQuotaPolicies(
  authDb: Database,
  filter?: { scope?: QuotaPolicyScope; subjectId?: string },
): Promise<QuotaPolicyEntry[]> {
  const clauses: SQL[] = [];
  if (filter?.scope) clauses.push(eq(quotaPolicy.scope, filter.scope));
  if (filter?.subjectId) clauses.push(eq(quotaPolicy.subjectId, filter.subjectId));

  const query = authDb.select().from(quotaPolicy);
  const rows = await many(clauses.length > 0 ? query.where(and(...clauses)) : query);
  return rows.map(toEntry);
}

export async function setQuotaPolicies(
  authDb: Database,
  input: {
    scope: QuotaPolicyScope;
    subjectId: string;
    limits: readonly { quotaKey: QuotaKey; limit: number | null }[];
    replace?: boolean;
  },
): Promise<QuotaPolicyEntry[]> {
  const { scope, subjectId, limits, replace = true } = input;
  const now = new Date();

  const existing = await many(
    authDb
      .select()
      .from(quotaPolicy)
      .where(and(eq(quotaPolicy.scope, scope), eq(quotaPolicy.subjectId, subjectId))),
  );
  const existingByKey = new Map(existing.map((row) => [row.quotaKey, row]));
  const incomingKeys = new Set<string>(limits.map((entry) => entry.quotaKey));

  if (replace) {
    for (const row of existing) {
      if (!incomingKeys.has(row.quotaKey)) {
        await authDb.delete(quotaPolicy).where(eq(quotaPolicy.id, row.id));
      }
    }
  }

  for (const entry of limits) {
    const current = existingByKey.get(entry.quotaKey);
    if (current) {
      await authDb
        .update(quotaPolicy)
        .set({ limit: entry.limit, updatedAt: now })
        .where(eq(quotaPolicy.id, current.id));
    } else {
      await authDb.insert(quotaPolicy).values({
        id: crypto.randomUUID(),
        scope,
        subjectId,
        quotaKey: entry.quotaKey,
        limit: entry.limit,
        updatedAt: now,
      });
    }
  }

  forgetSpaceQuotas();
  return listQuotaPolicies(authDb, { scope, subjectId });
}

export async function deleteQuotaPolicies(
  authDb: Database,
  input: {
    scope: QuotaPolicyScope;
    subjectId: string;
    quotaKey?: QuotaKey;
  },
): Promise<void> {
  const clauses: SQL[] = [
    eq(quotaPolicy.scope, input.scope),
    eq(quotaPolicy.subjectId, input.subjectId),
  ];
  if (input.quotaKey) {
    clauses.push(eq(quotaPolicy.quotaKey, input.quotaKey));
  }
  await authDb.delete(quotaPolicy).where(and(...clauses));
  forgetSpaceQuotas();
}
