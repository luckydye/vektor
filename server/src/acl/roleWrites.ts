import { resolveGranteeName } from "#acl/directory.ts";
import { InvalidAclRequestError } from "#acl/errors.ts";
import { resolveIdentity } from "#acl/identity.ts";
import {
  highestPermission,
  meetsPermissionLevel,
  Permission,
  PUBLIC_GROUP,
  permissionLevel,
  ResourceType,
} from "#acl/permissions.ts";
import {
  grantSpaceRole,
  listSpaceRoles,
  revokeSpaceRole,
  rolesHeldBy,
  syncSpaceGuests,
} from "#acl/spaceRoles.ts";
import { listUserPermissions } from "#acl/store.ts";
import { type CoreTxInvoke, coreTx, invoke } from "#core/client.ts";
import type { AclEntry, AclGrantee } from "#core/types.ts";
import type { AccessServices } from "#services/services.ts";

type AclTx = CoreTxInvoke;

interface RoleGrantee {
  userId?: string;
  groupId?: string;
}

interface RoleWrite {
  spaceId: string;
  resourceType: ResourceType;
  resourceId: string;
  grantee: RoleGrantee;
  role: Permission | undefined;
  actorUserId: string;
  actorIsOwner: boolean;
}

type RoleWriteResult =
  | { outcome: "granted"; entry: AclEntry }
  | { outcome: "revoked" }
  | { outcome: "needs-owner" }
  | { outcome: "last-owner" };

const EDITOR_DELEGABLE_SCOPES: readonly ResourceType[] = [
  ResourceType.DOCUMENT,
  ResourceType.DOCUMENT_TREE,
  ResourceType.CATEGORY,
];

const EDITOR_WITHDRAWABLE_SCOPES: readonly ResourceType[] = [
  ResourceType.DOCUMENT,
  ResourceType.DOCUMENT_TREE,
];

async function currentRoleOnResource(
  tx: AclTx,
  resourceType: ResourceType,
  resourceId: string,
  grantee: RoleGrantee,
): Promise<Permission | undefined> {
  const entries = await tx("access.list", { resourceType, resourceId });
  return highestPermission(
    entries
      .filter(
        (entry) =>
          (grantee.userId && entry.userId === grantee.userId && !entry.groupId) ||
          (grantee.groupId && entry.groupId === grantee.groupId && !entry.userId),
      )
      .map((entry) => entry.permission),
  );
}

async function requiredRoleForRoleWrite(
  tx: AclTx,
  resourceType: ResourceType,
  resourceId: string,
  grantee: RoleGrantee,
  role: Permission | undefined,
): Promise<Permission> {
  if (meetsPermissionLevel(role, Permission.OWNER)) {
    return Permission.OWNER;
  }

  if (!EDITOR_DELEGABLE_SCOPES.includes(resourceType)) {
    return Permission.OWNER;
  }

  if (grantee.groupId) {
    return Permission.OWNER;
  }

  const displaced = await currentRoleOnResource(tx, resourceType, resourceId, grantee);

  if (meetsPermissionLevel(displaced, Permission.OWNER)) {
    return Permission.OWNER;
  }

  const withdraws =
    !role ||
    (displaced !== undefined && permissionLevel(role) < permissionLevel(displaced));
  if (withdraws && !EDITOR_WITHDRAWABLE_SCOPES.includes(resourceType)) {
    return Permission.OWNER;
  }

  return Permission.EDITOR;
}

export async function writeRolePermission(
  services: AccessServices,
  write: RoleWrite,
): Promise<RoleWriteResult> {
  const targetName = await resolveGranteeName(services.identity, write.grantee.userId);
  const grantee = { ...write.grantee, targetName };

  if (write.resourceType === ResourceType.SPACE) {
    return writeSpaceRole(services, write, grantee);
  }

  const result = await writeResourceRole(write, grantee);
  if (result.outcome !== "needs-owner") {
    await syncSpaceGuests(services.authDb, write.spaceId);
  }
  return result;
}

async function writeSpaceRole(
  { authDb }: AccessServices,
  { spaceId, resourceId, role, actorUserId, actorIsOwner }: RoleWrite,
  grantee: AclGrantee,
): Promise<RoleWriteResult> {
  if (resourceId !== spaceId) {
    throw new InvalidAclRequestError("A space role can only be written on its own space");
  }
  if (!actorIsOwner) return { outcome: "needs-owner" };

  const actor = { userId: actorUserId };
  return role
    ? grantSpaceRole(authDb, spaceId, grantee, role, actor)
    : revokeSpaceRole(authDb, spaceId, grantee, actor);
}

async function writeResourceRole(
  write: RoleWrite,
  grantee: AclGrantee,
): Promise<RoleWriteResult> {
  return coreTx<RoleWriteResult>(
    write.spaceId,
    { userId: write.actorUserId },
    async (tx) => {
      const requiredRole = await requiredRoleForRoleWrite(
        tx,
        write.resourceType,
        write.resourceId,
        write.grantee,
        write.role,
      );
      if (requiredRole === Permission.OWNER && !write.actorIsOwner) {
        return { outcome: "needs-owner" };
      }

      if (write.role) {
        const entry = await tx("acl.grant", {
          resourceType: write.resourceType,
          resourceId: write.resourceId,
          ...grantee,
          permission: write.role,
        });
        return { outcome: "granted", entry: entry };
      }

      await tx("acl.revoke", {
        resourceType: write.resourceType,
        resourceId: write.resourceId,
        ...grantee,
      });
      return { outcome: "revoked" };
    },
  );
}

type LeaveSpaceResult =
  | { outcome: "left" }
  | { outcome: "owner" }
  | { outcome: "group-member" }
  | { outcome: "not-a-member" };

export async function leaveSpace(
  { authDb, identity }: AccessServices,
  spaceId: string,
  userId: string,
): Promise<LeaveSpaceResult> {
  const caller = await resolveIdentity(identity, userId);
  const targetName = await resolveGranteeName(identity, userId);
  const roles = rolesHeldBy(await listSpaceRoles(authDb, spaceId), userId, caller.groups);
  if (highestPermission(roles.map((role) => role.permission)) === Permission.OWNER) {
    return { outcome: "owner" };
  }

  const grants = [
    ...roles,
    ...(await listUserPermissions(spaceId, userId, caller.groups)).filter(
      (entry) => entry.resourceType !== ResourceType.FEATURE,
    ),
  ];

  if (grants.some((entry) => entry.groupId && entry.groupId !== PUBLIC_GROUP)) {
    return { outcome: "group-member" };
  }

  if (!grants.some((entry) => entry.userId === userId && !entry.kind)) {
    return { outcome: "not-a-member" };
  }

  const left = await revokeSpaceRole(authDb, spaceId, { userId, targetName }, { userId });
  if (left.outcome === "last-owner") return { outcome: "owner" };
  await invoke(spaceId, "acl.revokeAllUserGrants", { userId, targetName }, { userId });
  await syncSpaceGuests(authDb, spaceId);
  return { outcome: "left" };
}
