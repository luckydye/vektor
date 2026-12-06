import {
  adminGroups,
  adminGroupsIn,
  maxSpacesPerUser,
  spaceCreationGroups,
} from "#acl/instanceGroups.ts";
import { PUBLIC_GROUP } from "#acl/permissions.ts";
import { getUserGroups } from "#acl/userGroups.ts";
import { isNoAuthMode, LOCAL_USER_ID } from "#config";
import { countSpacesCreatedBy } from "#db/auth/spaceIndex.ts";
import type { Platform } from "#platform/platform.ts";
import { requestScope } from "#utils/requestScope.ts";

export interface ResolvedIdentity {
  userId: string | null;
  groups: string[];
  isInstanceAdmin: boolean;
}

export function principalOf(identity: ResolvedIdentity): string {
  return identity.userId || "";
}

export type AccessIdentity = string | null | ResolvedIdentity;

export async function toIdentity(
  platform: Platform,
  who: AccessIdentity,
): Promise<ResolvedIdentity> {
  if (who === null || typeof who === "string")
    return await resolveIdentity(platform, who);
  return who;
}

const ANONYMOUS: ResolvedIdentity = Object.freeze({
  userId: null,
  groups: Object.freeze([PUBLIC_GROUP]) as string[],
  isInstanceAdmin: false,
});

export function resolveIdentity(
  platform: Platform,
  userId: string | null,
): Promise<ResolvedIdentity> {
  return requestScope.memoize(`identity:${userId ?? ""}`, () =>
    resolveUncached(platform, userId),
  );
}

async function resolveUncached(
  platform: Platform,
  userId: string | null,
): Promise<ResolvedIdentity> {
  if (!userId) return ANONYMOUS;

  const groups = await getUserGroups(platform, userId);
  return {
    userId,
    groups,
    isInstanceAdmin:
      (isNoAuthMode() && userId === LOCAL_USER_ID) || adminGroupsIn(groups).length > 0,
  };
}

export async function isInstanceAdmin(
  platform: Platform,
  userId: string | null | undefined,
): Promise<boolean> {
  if (!userId) return false;
  if (isNoAuthMode() && userId === LOCAL_USER_ID) return true;
  if (adminGroups().length === 0) return false;

  return (await resolveIdentity(platform, userId)).isInstanceAdmin;
}

export async function userAdminGroups(
  platform: Platform,
  userId: string,
): Promise<string[]> {
  if (adminGroups().length === 0) return [];
  return adminGroupsIn((await resolveIdentity(platform, userId)).groups);
}

export async function canCreateSpace(
  platform: Platform,
  userId: string,
): Promise<boolean> {
  return (await spaceCreationRejection(platform, userId)) === null;
}

export async function spaceCreationRejection(
  platform: Platform,
  userId: string,
): Promise<string | null> {
  if (isNoAuthMode() && userId === LOCAL_USER_ID) return null;

  const identity = await resolveIdentity(platform, userId);
  if (identity.isInstanceAdmin) return null;

  if (!allowedToCreateSpaces(identity)) {
    return "You are not allowed to create spaces";
  }

  const limit = maxSpacesPerUser();
  if (limit > 0 && (await countSpacesCreatedBy(platform, userId)) >= limit) {
    return `You have reached the limit of ${limit} spaces; delete one to create another`;
  }

  return null;
}

function allowedToCreateSpaces(identity: ResolvedIdentity): boolean {
  const allowed = spaceCreationGroups();
  if (allowed === null) return true;
  return allowed.length > 0 && identity.groups.some((group) => allowed.includes(group));
}
