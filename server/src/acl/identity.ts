import type { Identity } from "@vektorapp/identity";
import { adminGroups, adminGroupsIn, spaceCreationGroups } from "#acl/instanceGroups.ts";
import { PUBLIC_GROUP } from "#acl/permissions.ts";
import { getUserGroups } from "#acl/userGroups.ts";
import { isNoAuthUser } from "#config";
import { countSpacesCreatedBy } from "#db/spaceIndex.ts";
import { quotaKeys } from "#quota/registry.ts";
import { resolveUserQuota } from "#quota/resolver.ts";
import type { AccessServices } from "#services/services.ts";
import { requestScope } from "#utils/requestScope.ts";

export interface ResolvedIdentity {
  userId: string | null;
  groups: string[];
  isInstanceAdmin: boolean;
}

export function principalOf(caller: ResolvedIdentity): string {
  return caller.userId || "";
}

export type AccessIdentity = string | null | ResolvedIdentity;

export async function toIdentity(
  identity: Identity,
  who: AccessIdentity,
): Promise<ResolvedIdentity> {
  if (who === null || typeof who === "string")
    return await resolveIdentity(identity, who);
  return who;
}

const ANONYMOUS: ResolvedIdentity = Object.freeze({
  userId: null,
  groups: Object.freeze([PUBLIC_GROUP]) as string[],
  isInstanceAdmin: false,
});

export function resolveIdentity(
  identity: Identity,
  userId: string | null,
): Promise<ResolvedIdentity> {
  return requestScope.memoize(`identity:${userId ?? ""}`, () =>
    resolveUncached(identity, userId),
  );
}

async function resolveUncached(
  identity: Identity,
  userId: string | null,
): Promise<ResolvedIdentity> {
  if (!userId) return ANONYMOUS;

  const groups = await getUserGroups(identity, userId);
  return {
    userId,
    groups,
    isInstanceAdmin: isNoAuthUser(userId) || adminGroupsIn(groups).length > 0,
  };
}

export async function isInstanceAdmin(
  identity: Identity,
  userId: string | null | undefined,
): Promise<boolean> {
  if (!userId) return false;
  if (isNoAuthUser(userId)) return true;
  if (adminGroups().length === 0) return false;

  return (await resolveIdentity(identity, userId)).isInstanceAdmin;
}

export async function userAdminGroups(
  identity: Identity,
  userId: string,
): Promise<string[]> {
  if (adminGroups().length === 0) return [];
  return adminGroupsIn((await resolveIdentity(identity, userId)).groups);
}

export async function canCreateSpace(
  services: AccessServices,
  userId: string,
): Promise<boolean> {
  return (await spaceCreationRejection(services, userId)) === null;
}

export async function spaceCreationRejection(
  services: AccessServices,
  userId: string,
): Promise<string | null> {
  if (isNoAuthUser(userId)) return null;

  const caller = await resolveIdentity(services.identity, userId);
  if (caller.isInstanceAdmin) return null;

  if (!allowedToCreateSpaces(caller)) {
    return "You are not allowed to create spaces";
  }

  const { limit } = await resolveUserQuota(services.authDb, quotaKeys.userSpacesCount, {
    userId,
    groups: caller.groups,
  });
  if (limit !== null && (await countSpacesCreatedBy(services.authDb, userId)) >= limit) {
    return `You have reached the limit of ${limit} spaces; delete one to create another`;
  }

  return null;
}

function allowedToCreateSpaces(caller: ResolvedIdentity): boolean {
  const allowed = spaceCreationGroups();
  if (allowed === null) return true;
  return allowed.length > 0 && caller.groups.some((group) => allowed.includes(group));
}
