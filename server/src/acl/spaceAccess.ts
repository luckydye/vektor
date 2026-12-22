import type { Identity } from "@vektorapp/identity";
import { canAccess } from "#acl/guards.ts";
import { principalOf, type ResolvedIdentity, resolveIdentity } from "#acl/identity.ts";
import { highestPermission, Permission, ResourceType } from "#acl/permissions.ts";
import { hasAnyResourceScopedAccess, listUserPermissions } from "#acl/store.ts";
import { invoke } from "#core/client.ts";
import { getIndexedSpaceBySlug } from "#db/spaceIndex.ts";
import type { AccessServices } from "#services/services.ts";
import { readIndexedSpaces, readSpace, type Space } from "#spaces/spaces.ts";

export async function getUserSpaceRole(
  identity: Identity,
  space: Space,
  userId: string,
): Promise<Permission | undefined> {
  const caller = await resolveIdentity(identity, userId);
  if (caller.isInstanceAdmin) return Permission.OWNER;

  try {
    return highestPermission(await spaceGrants(space, userId, caller.groups));
  } catch {
    return undefined;
  }
}

async function spaceGrants(
  space: Space,
  userId: string,
  userGroups: string[],
): Promise<string[]> {
  const permissions = await listUserPermissions(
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
  identity: Identity,
  space: Space,
  caller: ResolvedIdentity,
): Promise<{ role?: Permission; reachable: boolean }> {
  const userId = principalOf(caller);
  try {
    const role = highestPermission(await spaceGrants(space, userId, caller.groups));
    if (role) return { role, reachable: true };
    return {
      reachable: await hasAnyResourceScopedAccess(
        identity,
        space.id,
        userId,
        caller.groups,
      ),
    };
  } catch {
    return { reachable: false };
  }
}

async function describeSpaceFor(
  identity: Identity,
  spaceId: string,
  caller: ResolvedIdentity,
): Promise<Space | null> {
  const space = await readSpace(identity, spaceId);
  if (!space) return null;

  const membership = await spaceMembership(identity, space, caller);
  let listed: Space;
  if (caller.isInstanceAdmin) {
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
    userPreferences: await invoke(spaceId, "preferences.user", {
      userId: principalOf(caller),
    }),
  };
}

export async function listUserSpaces(
  services: AccessServices,
  userId: string,
): Promise<Space[]> {
  const caller = await resolveIdentity(services.identity, userId);
  return await readIndexedSpaces(services.authDb, (spaceId) =>
    describeSpaceFor(services.identity, spaceId, caller),
  );
}

export async function findUserSpaceBySlug(
  services: AccessServices,
  userId: string,
  slug: string,
): Promise<Space | null> {
  const indexed = await getIndexedSpaceBySlug(services.authDb, slug);
  if (!indexed) return null;
  return await describeSpaceFor(
    services.identity,
    indexed.spaceId,
    await resolveIdentity(services.identity, userId),
  );
}

export async function listPublicSpaces(services: AccessServices): Promise<Space[]> {
  return await readIndexedSpaces(services.authDb, async (spaceId) => {
    const space = await readSpace(services.identity, spaceId);
    if (!space) return null;
    try {
      const canView = await canAccess(
        services,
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
