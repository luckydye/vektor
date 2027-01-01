import type { Identity } from "@vektorapp/identity";
import { GROUP_NAME_PATTERN } from "@vektorapp/identity/groups";
import { and, eq, ne, or, type SQL, sql } from "drizzle-orm";
import { InvalidAclRequestError } from "#acl/errors.ts";
import { Permission, ResourceType } from "#acl/permissions.ts";
import { type CoreActor, invoke } from "#core/client.ts";
import type { AclEntry, AclGrantee } from "#core/types.ts";
import type { Database } from "#db/client/connection.ts";
import { exec, inList, many, one } from "#db/client/query.ts";
import { spaceGuest, spaceInvitation, spaceRole } from "#db/schema/spaceAccess.ts";
import { requestScope } from "#utils/requestScope.ts";

type SpaceRoleRow = typeof spaceRole.$inferSelect;

export type SpaceRoleWrite =
  | { outcome: "granted"; entry: AclEntry }
  | { outcome: "revoked" }
  | { outcome: "last-owner" };

function toEntry(row: SpaceRoleRow): AclEntry {
  return {
    resourceType: ResourceType.SPACE,
    resourceId: row.spaceId,
    userId: row.granteeType === "user" ? row.granteeId : undefined,
    groupId: row.granteeType === "group" ? row.granteeId : undefined,
    permission: row.permission,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    kind: null,
  };
}

function granteeColumns({ userId, groupId }: AclGrantee) {
  if (userId) return { granteeType: "user" as const, granteeId: userId };
  if (!groupId) throw new InvalidAclRequestError("A role needs a user or a group");
  if (!GROUP_NAME_PATTERN.test(groupId)) {
    throw new InvalidAclRequestError("Invalid group name");
  }
  return { granteeType: "group" as const, granteeId: groupId };
}

export function listSpaceRoles(authDb: Database, spaceId: string): Promise<AclEntry[]> {
  return requestScope.memoize(`acl:roles:${spaceId}`, async () => {
    const rows = await many(
      authDb.select().from(spaceRole).where(eq(spaceRole.spaceId, spaceId)).$withCache(),
    );
    return rows.map(toEntry);
  });
}

export async function listRolesOfSpaces(
  authDb: Database,
  spaceIds: string[],
): Promise<AclEntry[]> {
  const rows = await many(
    authDb.select().from(spaceRole).where(inList(spaceRole.spaceId, spaceIds)),
  );
  return rows.map(toEntry);
}

export function rolesHeldBy(
  roles: AclEntry[],
  userId: string,
  groups: string[],
): AclEntry[] {
  return roles.filter((role) =>
    role.groupId ? groups.includes(role.groupId) : role.userId === userId,
  );
}

function names(
  table: typeof spaceRole | typeof spaceGuest,
  userId: string,
  groups: string[],
): SQL | undefined {
  return or(
    and(eq(table.granteeType, "user"), eq(table.granteeId, userId)),
    and(eq(table.granteeType, "group"), inList(table.granteeId, groups)),
  );
}

export async function spaceIdsWithRole(
  authDb: Database,
  userId: string,
  groups: string[],
): Promise<string[]> {
  const rows = await many(
    authDb
      .selectDistinct({ spaceId: spaceRole.spaceId })
      .from(spaceRole)
      .where(names(spaceRole, userId, groups)),
  );
  return rows.map(({ spaceId }) => spaceId);
}

export async function spaceIdsAsGuest(
  authDb: Database,
  userId: string,
  groups: string[],
): Promise<string[]> {
  const rows = await many(
    authDb
      .selectDistinct({ spaceId: spaceGuest.spaceId })
      .from(spaceGuest)
      .where(names(spaceGuest, userId, groups)),
  );
  return rows.map(({ spaceId }) => spaceId);
}

/** Part of the write itself, so that two owners cannot remove each other at once. */
function leavesAnOwner(
  spaceId: string,
  { granteeType, granteeId }: ReturnType<typeof granteeColumns>,
): SQL | undefined {
  return or(
    ne(spaceRole.permission, Permission.OWNER),
    sql`EXISTS (
      SELECT 1 FROM space_role AS other
      WHERE other.space_id = ${spaceId} AND other.permission = ${Permission.OWNER}
        AND NOT (other.grantee_type = ${granteeType} AND other.grantee_id = ${granteeId})
    )`,
  );
}

async function findSpaceRole(
  authDb: Database,
  spaceId: string,
  grantee: ReturnType<typeof granteeColumns>,
): Promise<SpaceRoleRow | undefined> {
  return one(
    authDb
      .select()
      .from(spaceRole)
      .where(
        and(
          eq(spaceRole.spaceId, spaceId),
          eq(spaceRole.granteeType, grantee.granteeType),
          eq(spaceRole.granteeId, grantee.granteeId),
        ),
      ),
  );
}

/** Stores a role without a trace in the space's audit log, for a space that may not exist yet. */
export async function putSpaceRole(
  authDb: Database,
  spaceId: string,
  grantee: AclGrantee,
  permission: Permission,
): Promise<AclEntry | null> {
  const columns = granteeColumns(grantee);
  const now = new Date();
  const written = await one(
    authDb
      .insert(spaceRole)
      .values({ spaceId, ...columns, permission, createdAt: now, updatedAt: now })
      .onConflictDoUpdate({
        target: [spaceRole.spaceId, spaceRole.granteeType, spaceRole.granteeId],
        set: { permission, updatedAt: now },
        setWhere:
          permission === Permission.OWNER ? undefined : leavesAnOwner(spaceId, columns),
      })
      .returning(),
  );
  requestScope.forgetPrefix("acl:");
  requestScope.forget(`quota:space:${spaceId}`);
  return written ? toEntry(written) : null;
}

export async function grantSpaceRole(
  authDb: Database,
  spaceId: string,
  grantee: AclGrantee,
  permission: Permission,
  actor: CoreActor,
): Promise<SpaceRoleWrite> {
  const previous = await findSpaceRole(authDb, spaceId, granteeColumns(grantee));
  const entry = await putSpaceRole(authDb, spaceId, grantee, permission);
  if (!entry) return { outcome: "last-owner" };
  if (previous?.permission !== permission) {
    await invoke(
      spaceId,
      "acl.logSpaceRole",
      { ...grantee, permission, previousPermission: previous?.permission },
      actor,
    );
  }
  return { outcome: "granted", entry };
}

export async function revokeSpaceRole(
  authDb: Database,
  spaceId: string,
  grantee: AclGrantee,
  actor: CoreActor,
): Promise<SpaceRoleWrite> {
  const columns = granteeColumns(grantee);
  const removed = await one(
    authDb
      .delete(spaceRole)
      .where(
        and(
          eq(spaceRole.spaceId, spaceId),
          eq(spaceRole.granteeType, columns.granteeType),
          eq(spaceRole.granteeId, columns.granteeId),
          leavesAnOwner(spaceId, columns),
        ),
      )
      .returning(),
  );
  requestScope.forgetPrefix("acl:");
  requestScope.forget(`quota:space:${spaceId}`);
  if (!removed) {
    return (await findSpaceRole(authDb, spaceId, columns))
      ? { outcome: "last-owner" }
      : { outcome: "revoked" };
  }
  await invoke(
    spaceId,
    "acl.logSpaceRole",
    { ...grantee, previousPermission: removed.permission },
    actor,
  );
  return { outcome: "revoked" };
}

/**
 * Takes over who holds a grant inside the space. Call it after the grants changed: it reads them
 * only once the old rows are gone, so of two calls at once, neither can lose the other's grantee.
 */
export async function syncSpaceGuests(authDb: Database, spaceId: string): Promise<void> {
  await authDb.delete(spaceGuest).where(eq(spaceGuest.spaceId, spaceId));
  const { userIds, groupIds } = await invoke(spaceId, "acl.getResourceScopedGrantees");
  for (const [type, ids] of [
    ["user", userIds],
    ["group", groupIds],
  ] as const) {
    if (ids.length === 0) continue;
    await exec(
      authDb,
      sql`INSERT OR IGNORE INTO space_guest (space_id, grantee_type, grantee_id)
          SELECT ${spaceId}, ${type}, value FROM json_each(${JSON.stringify(ids)})`,
    );
  }
}

/**
 * Moves the roles that a space's own database used to hold.
 *
 * @deprecated Only databases from before `space_role` have any.
 */
export async function moveSpaceRoles(authDb: Database, spaceId: string): Promise<void> {
  const stored = await invoke(spaceId, "access.list", {
    resourceType: ResourceType.SPACE,
    resourceId: spaceId,
  });
  const roles = stored.filter((entry) => !entry.kind);
  if (roles.length === 0) return;

  const known = await many(
    authDb.select().from(spaceRole).where(eq(spaceRole.spaceId, spaceId)).limit(1),
  );
  if (known.length === 0) {
    await authDb.insert(spaceRole).values(
      roles.map(({ userId, groupId, permission, createdAt, updatedAt }) => ({
        spaceId,
        ...granteeColumns({ userId, groupId }),
        permission,
        createdAt,
        updatedAt,
      })),
    );
  }
  await invoke(spaceId, "acl.dropSpaceRoles");
}

export async function forgetSpaceAccess(
  authDb: Database,
  spaceId: string,
): Promise<void> {
  await authDb.delete(spaceRole).where(eq(spaceRole.spaceId, spaceId));
  await authDb.delete(spaceInvitation).where(eq(spaceInvitation.spaceId, spaceId));
  await authDb.delete(spaceGuest).where(eq(spaceGuest.spaceId, spaceId));
}

/** How many people hold a role on each space, by themselves or through a group. */
export async function countMembers(
  identity: Identity,
  roles: AclEntry[],
): Promise<Map<string, number>> {
  const groupIds = new Set(roles.flatMap(({ groupId }) => groupId ?? []));
  const accounts = await identity.users.inGroups([...groupIds]);

  const members = new Map<string, Set<string>>();
  for (const { resourceId, userId, groupId } of roles) {
    const ids = members.get(resourceId) ?? new Set<string>();
    members.set(resourceId, ids);
    if (userId) ids.add(userId);
    if (!groupId) continue;
    for (const account of accounts) {
      if (account.groups.includes(groupId)) ids.add(account.id);
    }
  }
  return new Map([...members].map(([spaceId, ids]) => [spaceId, ids.size]));
}
