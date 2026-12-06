/**
 * Writing a role grant, as a domain operation: who may hand out which role has
 * to be decided in the same transaction as the write it gates, or the role the
 * caller is checked against is not the one the write displaces. So the rules
 * answer with a {@link RoleWriteResult} and the route turns it into a status.
 */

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

/** One call inside a core transaction. */
type AclTx = <R = unknown>(method: string, args?: Record<string, unknown>) => Promise<R>;

/** Who a role is being written for: exactly one of the two. */
export interface RoleGrantee {
  userId?: string;
  groupId?: string;
}

/** What {@link writeRolePermission} was asked to do, and by whom. */
export interface RoleWrite {
  spaceId: string;
  resourceType: ResourceType;
  resourceId: string;
  grantee: RoleGrantee;
  /** The role to leave behind, or `undefined` to revoke. */
  role: Permission | undefined;
  actorUserId: string;
  /** Whether the actor holds `owner` on the space, decided before the write. */
  actorIsOwner: boolean;
}

/**
 * The outcome of a role write. The two refusals are decisions the transaction
 * reached, not errors: `needs-owner` is a 403 and `last-owner` a 400, but that
 * translation belongs to whoever is answering a request.
 */
export type RoleWriteResult =
  | { outcome: "granted"; entry: AclEntry }
  | { outcome: "revoked" }
  | { outcome: "needs-owner" }
  | { outcome: "last-owner" };

// Space scope is absent on purpose: who the space admits is space-wide
// configuration, next to renaming and deletion, so it stays owner-only.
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

  // A group is a class of people the space admits, not a per-resource share —
  // the synthetic `public` group most of all. Owners decide who is in reach.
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

/** Whether this write would leave the space without an owner. */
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

/**
 * Grant or revoke a role, deciding inside the transaction whether the actor may:
 * an editor may reshare a document but not touch a grant that outranks their
 * own, and a space must keep an owner. A refusal returns before any write.
 */
export async function writeRolePermission(
  platform: Platform,
  write: RoleWrite,
): Promise<RoleWriteResult> {
  // Ahead of the transaction: a display name for the audit trail decides
  // nothing, and it reads the auth database rather than this space.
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

/** What {@link leaveSpace} did, and why it did nothing when it did not. */
export type LeaveSpaceResult =
  | { outcome: "left" }
  | { outcome: "owner" }
  | { outcome: "group-member" }
  | { outcome: "not-a-member" };

/**
 * Take `userId` out of a space by revoking every grant that names them. A
 * group's grant is not theirs to leave, and ownership is not shed this way: an
 * owner transfers the space or deletes it. Refusals are outcomes, like the role
 * writes above, so the route can say which of the three happened.
 */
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

  // The synthetic public group is every caller, not a membership: it neither
  // makes leaving impossible nor keeps the space in their list.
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
