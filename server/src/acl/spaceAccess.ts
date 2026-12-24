import { principalOf, type ResolvedIdentity, resolveIdentity } from "#acl/identity.ts";
import { highestPermission, Permission, PUBLIC_GROUP } from "#acl/permissions.ts";
import {
  countMembers,
  listRolesOfSpaces,
  listSpaceRoles,
  rolesHeldBy,
  spaceIdsAsGuest,
  spaceIdsWithRole,
} from "#acl/spaceRoles.ts";
import type { AclEntry } from "#core/types.ts";
import {
  type ActiveSpaceIndexRecord,
  getIndexedSpaceBySlug,
  type ListedSpaceRecord,
  listIndexedSpaces,
} from "#db/spaceIndex.ts";
import type { AccessServices } from "#services/services.ts";
import type { Space } from "#spaces/spaces.ts";

function roleOf(
  roles: AclEntry[],
  userId: string,
  groups: string[],
): Permission | undefined {
  return highestPermission(
    rolesHeldBy(roles, userId, groups).map((role) => role.permission),
  );
}

export async function getUserSpaceRole(
  services: AccessServices,
  space: Space,
  userId: string,
): Promise<Permission | undefined> {
  const caller = await resolveIdentity(services.identity, userId);
  if (caller.isInstanceAdmin) return Permission.OWNER;

  return roleOf(await listSpaceRoles(services.authDb, space.id), userId, caller.groups);
}

async function reachableSpaceIds(
  { authDb }: AccessServices,
  caller: ResolvedIdentity,
): Promise<Set<string>> {
  const userId = principalOf(caller);
  const [withRole, asGuest] = await Promise.all([
    spaceIdsWithRole(authDb, userId, caller.groups),
    spaceIdsAsGuest(authDb, userId, caller.groups),
  ]);
  return new Set([...withRole, ...asGuest]);
}

/** Describes spaces from the auth database alone, however many there are. */
async function describeSpaces(
  { authDb, identity }: AccessServices,
  records: ListedSpaceRecord[],
  userId: string,
  groups: string[],
): Promise<Space[]> {
  const roles = await listRolesOfSpaces(
    authDb,
    records.map(({ spaceId }) => spaceId),
  );
  const memberCounts = await countMembers(identity, roles);
  const rolesBySpace = Map.groupBy(roles, ({ resourceId }) => resourceId);

  return records.map((record) => ({
    id: record.spaceId,
    name: record.name,
    slug: record.slug,
    createdBy: record.createdBy,
    preferences: record.preferences,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    memberCount: memberCounts.get(record.spaceId) ?? 0,
    userRole: roleOf(rolesBySpace.get(record.spaceId) ?? [], userId, groups),
  }));
}

export async function listUserSpaces(
  services: AccessServices,
  userId: string,
): Promise<Space[]> {
  const caller = await resolveIdentity(services.identity, userId);
  const reachable = await reachableSpaceIds(services, caller);
  const spaces = await describeSpaces(
    services,
    await listIndexedSpaces(
      services.authDb,
      caller.isInstanceAdmin ? undefined : [...reachable],
    ),
    principalOf(caller),
    caller.groups,
  );
  if (!caller.isInstanceAdmin) return spaces;

  return spaces.map((space) => ({
    ...space,
    userRole: Permission.OWNER,
    adminAccess: !reachable.has(space.id),
  }));
}

export async function findUserSpaceBySlug(
  services: AccessServices,
  userId: string,
  slug: string,
): Promise<ActiveSpaceIndexRecord | null> {
  const indexed = await getIndexedSpaceBySlug(services.authDb, slug);
  if (!indexed) return null;

  const caller = await resolveIdentity(services.identity, userId);
  if (caller.isInstanceAdmin) return indexed;
  return (await reachableSpaceIds(services, caller)).has(indexed.spaceId)
    ? indexed
    : null;
}

export async function listPublicSpaces(services: AccessServices): Promise<Space[]> {
  const spaceIds = await spaceIdsWithRole(services.authDb, "", [PUBLIC_GROUP]);
  const records = await listIndexedSpaces(services.authDb, spaceIds);
  const spaces = await describeSpaces(services, records, "", [PUBLIC_GROUP]);
  return spaces.map((space) => ({ ...space, userRole: Permission.VIEWER }));
}
