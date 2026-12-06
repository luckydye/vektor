import { resolveGranteeName } from "#acl/directory.ts";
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
  type AclEntry,
  aclEntryFromCore,
  type CoreAclEntry,
  listUserPermissions,
} from "#acl/store.ts";
import { coreTx } from "#core/client.ts";
import type { Platform } from "#platform/platform.ts";

type AclTx = <R = unknown>(method: string, args?: Record<string, unknown>) => Promise<R>;

export interface RoleGrantee {
  userId?: string;
  groupId?: string;
}

export interface RoleWrite {
  spaceId: string;
  resourceType: ResourceType;
  resourceId: string;
  grantee: RoleGrantee;
  role: Permission | undefined;
  actorUserId: string;
  actorIsOwner: boolean;
}

export type RoleWriteResult =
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
  const entries = await tx<CoreAclEntry[]>("access.list", { resourceType, resourceId });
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

async function removesLastOwner(
  tx: AclTx,
  spaceId: string,
  resourceType: ResourceType,
  resourceId: string,
  grantee: RoleGrantee,
  resultingRole: Permission | undefined,
): Promise<boolean> {
  if (
    resourceType !== ResourceType.SPACE ||
    resourceId !== spaceId ||
    resultingRole === Permission.OWNER
  ) {
    return false;
  }

  const ownerEntries = (
    await tx<CoreAclEntry[]>("access.list", {
      resourceType: ResourceType.SPACE,
      resourceId: spaceId,
    })
  ).filter((entry) => entry.permission === Permission.OWNER && !entry.kind);
  const targetsOwner = (entry: (typeof ownerEntries)[number]) => {
    if (resultingRole === undefined) {
      return (
        (grantee.userId === undefined || entry.userId === grantee.userId) &&
        (grantee.groupId === undefined || entry.groupId === grantee.groupId)
      );
    }
    if (grantee.userId !== undefined) {
      return entry.userId === grantee.userId && entry.groupId === undefined;
    }
    return entry.groupId === grantee.groupId && entry.userId === undefined;
  };

  return ownerEntries.some(targetsOwner) && ownerEntries.every(targetsOwner);
}

export async function writeRolePermission(
  platform: Platform,
  write: RoleWrite,
): Promise<RoleWriteResult> {
  const targetName = await resolveGranteeName(platform, write.grantee.userId);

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

      if (
        await removesLastOwner(
          tx,
          write.spaceId,
          write.resourceType,
          write.resourceId,
          write.grantee,
          write.role,
        )
      ) {
        return { outcome: "last-owner" };
      }

      const grantee = { ...write.grantee, targetName };
      if (write.role) {
        const entry = await tx<CoreAclEntry>("acl.grant", {
          resourceType: write.resourceType,
          resourceId: write.resourceId,
          ...grantee,
          permission: write.role,
        });
        return { outcome: "granted", entry: aclEntryFromCore(entry) };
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

export type LeaveSpaceResult =
  | { outcome: "left" }
  | { outcome: "owner" }
  | { outcome: "group-member" }
  | { outcome: "not-a-member" };

export async function leaveSpace(
  platform: Platform,
  spaceId: string,
  userId: string,
): Promise<LeaveSpaceResult> {
  const identity = await resolveIdentity(platform, userId);
  const targetName = await resolveGranteeName(platform, userId);
  const grants = (
    await listUserPermissions(platform, spaceId, userId, identity.groups)
  ).filter((entry) => entry.resourceType !== ResourceType.FEATURE);

  const spaceRole = highestPermission(
    grants
      .filter(
        (entry) =>
          entry.resourceType === ResourceType.SPACE && entry.resourceId === spaceId,
      )
      .map((entry) => entry.permission),
  );
  if (spaceRole === Permission.OWNER) return { outcome: "owner" };

  if (grants.some((entry) => entry.groupId && entry.groupId !== PUBLIC_GROUP)) {
    return { outcome: "group-member" };
  }

  if (!grants.some((entry) => entry.userId === userId && !entry.kind)) {
    return { outcome: "not-a-member" };
  }

  await coreTx(spaceId, { userId }, async (tx) => {
    await tx("acl.revokeAllUserGrants", { userId, targetName });
  });
  return { outcome: "left" };
}
