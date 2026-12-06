import { GROUP_NAME_PATTERN } from "#acl/permissions.ts";

export const NO_GROUPS = "[]";

export function sanitizeOAuthGroups(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) return NO_GROUPS;
  const groups = raw
    .filter((g): g is string => typeof g === "string" && GROUP_NAME_PATTERN.test(g))
    .slice(0, 100);
  return JSON.stringify([...new Set(groups)]);
}
