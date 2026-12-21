import { canAccess } from "#acl/guards.ts";
import { principalOf, type ResolvedIdentity, resolveIdentity } from "#acl/identity.ts";
import { highestPermission, Permission, ResourceType } from "#acl/permissions.ts";
import { hasAnyResourceScopedAccess, listUserPermissions } from "#acl/store.ts";
import { invoke } from "#core/client.ts";
import { getIndexedSpaceBySlug } from "#db/auth/spaceIndex.ts";
import { initializeDatabases } from "#db/client/db.ts";
import type { SpaceStore } from "#db/client/store.ts";
import type { Platform } from "#platform/platform.ts";
import { readIndexedSpaces, readSpace, type Space } from "#spaces/spaces.ts";

export async function getUserSpaceRole(
  platform: Platform,
  space: Space,
  userId: string,
): Promise<Permission | undefined> {
  const identity = await resolveIdentity(platform, userId);
  if (identity.isInstanceAdmin) return Permission.OWNER;

  try {
    return highestPermission(await spaceGrants(platform, space, userId, identity.groups));
  } catch {
    return undefined;
  }
}

async function spaceGrants(
  platform: Platform,
  space: Space,
  userId: string,
  userGroups: string[],
): Promise<string[]> {
  const permissions = await listUserPermissions(
    platform,
    space.id,
    userId,
    userGroups,
    ResourceType.SPACE,
  );
  return permissions
    .filter((p) => p.resourceType === ResourceType.SPACE && p.resourceId === space.id)
    .map((p) => p.permission);
}

async function spaceMembership(
  platform: Platform,
  space: Space,
  identity: ResolvedIdentity,
): Promise<{ role?: Permission; reachable: boolean }> {
  const userId = principalOf(identity);
  try {
    const role = highestPermission(
      await spaceGrants(platform, space, userId, identity.groups),
    );
    if (role) return { role, reachable: true };
    return {
      reachable: await hasAnyResourceScopedAccess(
        platform,
        space.id,
        userId,
        identity.groups,
      ),
    };
  } catch {
    return { reachable: false };
  }
}

async function describeSpaceFor(
  store: SpaceStore,
  identity: ResolvedIdentity,
): Promise<Space | null> {
  const space = await readSpace(store);
  if (!space) return null;

  const membership = await spaceMembership(store.platform, space, identity);
  let listed: Space;
  if (identity.isInstanceAdmin) {
    listed = { ...space, userRole: Permission.OWNER, adminAccess: !membership.reachable };
  } else if (membership.role) {
    listed = { ...space, userRole: membership.role };
  } else if (membership.reachable) {
    listed = { ...space };
  } else {
    return null;
  }
  return {
    ...listed,
    userPreferences: await invoke(store, "preferences.user", {
      userId: principalOf(identity),
    }),
  };
}

export async function listUserSpaces(
  platform: Platform,
  userId: string,
): Promise<Space[]> {
  const identity = await resolveIdentity(platform, userId);
  return await readIndexedSpaces(platform, (store) => describeSpaceFor(store, identity));
}

export async function findUserSpaceBySlug(
  platform: Platform,
  userId: string,
  slug: string,
): Promise<Space | null> {
  await initializeDatabases(platform);
  const indexed = await getIndexedSpaceBySlug(platform, slug);
  if (!indexed) return null;
  return await describeSpaceFor(
    { platform, spaceId: indexed.spaceId },
    await resolveIdentity(platform, userId),
  );
}

export async function listPublicSpaces(platform: Platform): Promise<Space[]> {
  return await readIndexedSpaces(platform, async (store) => {
    const space = await readSpace(store);
    if (!space) return null;
    try {
      const canView = await canAccess(
        platform,
        space.id,
        { type: ResourceType.SPACE, id: space.id },
        null,
        Permission.VIEWER,
      );
      return canView ? { ...space, userRole: "viewer" } : null;
    } catch {
      return null;
    }
  });
}
