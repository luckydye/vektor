import { principalOf, type ResolvedIdentity, resolveIdentity } from "#acl/identity.ts";
import {
  AclKind,
  type AclViewer,
  type Feature,
  GROUP_NAME_PATTERN,
  isPermission,
  meetsPermissionLevel,
  Permission,
  PUBLIC_GROUP,
  permissionLevel,
  permissionsAtLeast,
  ResourceType,
  resolveFeature,
  strongestGrant,
  weakerPermission,
} from "#acl/permissions.ts";
import { isNoAuthMode, LOCAL_USER_ID } from "#config";
import { type CoreActor, invoke } from "#core/client.ts";
import type { SpaceStore } from "#db/client/store.ts";
import { createAuditLog } from "#db/space/auditLogs.ts";
import type { Platform } from "#platform/platform.ts";
import { requestScope } from "#utils/requestScope.ts";

export interface AclEntry {
  resourceType: string;
  resourceId: string;
  userId?: string;
  groupId?: string;
  permission: string;
  createdAt: Date;
  updatedAt: Date;
  /**
   * Which credential the grant carries, null on an ordinary one. Carried out to
   * every caller so telling a credential from a person never needs its id.
   */
  kind?: string | null;
}

type AclRow = {
  resourceType: string;
  resourceId: string;
  userId: string | null;
  groupId: string | null;
  permission: string;
  createdAt: Date;
  updatedAt: Date;
  /** Set only on a credential row: the issuer whose access bounds this grant. */
  createdBy?: string | null;
  kind?: string | null;
};

/** An `acl` row as the core serialises it: timestamps are Unix seconds. */
type CoreAclRow = {
  resourceType: string;
  resourceId: string;
  userId: string | null;
  groupId: string | null;
  permission: string;
  createdAt: number;
  updatedAt: number;
  kind?: string | null;
  createdBy?: string | null;
};

/** An `acl` entry as the core serialises it: timestamps are Unix seconds. */
export type CoreAclEntry = {
  resourceType: string;
  resourceId: string;
  userId?: string;
  groupId?: string;
  permission: string;
  createdAt: number;
  updatedAt: number;
  kind?: string | null;
};

/** The actor a core write is attributed to in the audit trail. */
function actorOf(userId?: string): CoreActor | undefined {
  return userId ? { userId } : undefined;
}

function fromCoreRow(row: CoreAclRow): AclRow {
  return {
    ...row,
    createdAt: new Date(row.createdAt * 1000),
    updatedAt: new Date(row.updatedAt * 1000),
    kind: row.kind ?? null,
  };
}

/** Revive an entry the core returned, whose dates are Unix seconds. */
export function aclEntryFromCore(row: CoreAclEntry): AclEntry {
  return {
    resourceType: row.resourceType,
    resourceId: row.resourceId,
    userId: row.userId || undefined,
    groupId: row.groupId || undefined,
    permission: row.permission,
    createdAt: new Date(row.createdAt * 1000),
    updatedAt: new Date(row.updatedAt * 1000),
    kind: row.kind ?? null,
  };
}

/**
 * Write an acl_grant / acl_revoke entry for a permission change.
 *
 * Document-scoped changes are logged against the document so they show up in
 * that document's activity; everything else (space membership, categories,
 * feature overrides) is logged against the space.
 *
 * Exported because access tokens write their own `acl` rows (they carry
 * credential columns `grantPermission` knows nothing about) and still have to
 * land in the same audit trail as every other grant.
 */
export async function logAclChange(
  store: SpaceStore,
  spaceId: string,
  params: {
    event: "acl_grant" | "acl_revoke";
    resourceType: ResourceType;
    resourceId: string;
    userId?: string;
    groupId?: string;
    permission?: string;
    previousPermission?: string;
    actorUserId?: string;
    /** The row's {@link AclKind}, when the grant carries a credential. */
    kind?: string | null;
    /**
     * Display name for `userId`, resolved by the caller from the directory. Left
     * out for a credential and for an id whose account is gone, either of which
     * is printed bare rather than called a user on the strength of its shape.
     */
    targetName?: string;
  },
): Promise<void> {
  const isDocumentScoped =
    params.resourceType === ResourceType.DOCUMENT ||
    params.resourceType === ResourceType.DOCUMENT_TREE;
  const targetName = params.kind ? undefined : params.targetName;
  const target = params.kind
    ? `credential ${params.userId}`
    : params.userId
      ? targetName
        ? `user ${targetName}`
        : params.userId
      : `group ${params.groupId}`;
  const scope =
    params.resourceType === ResourceType.SPACE
      ? "the space"
      : `${params.resourceType} ${params.resourceId}`;

  await createAuditLog(store, {
    spaceId,
    docId: isDocumentScoped ? params.resourceId : spaceId,
    userId: params.actorUserId,
    event: params.event,
    details: {
      message:
        params.event === "acl_grant"
          ? `Granted ${params.permission} permission on ${scope} to ${target}`
          : `Revoked permission on ${scope} from ${target}`,
      permission: params.permission,
      previousValue: params.previousPermission,
      targetUserId: params.userId,
      targetGroupId: params.groupId,
      targetName,
      resourceType: params.resourceType,
      resourceId: params.resourceId,
    },
  });
}

/**
 * Who a grant is written for: a user or a group, never both. Both unset names
 * every grantee on the resource, which only a revoke may ask for.
 */
export interface AclGrantee {
  userId?: string;
  groupId?: string;
  /** See {@link logAclChange}: the audit trail's display name for `userId`. */
  targetName?: string;
}

export async function grantPermission(
  store: SpaceStore,
  resourceType: ResourceType,
  resourceId: string,
  grantee: AclGrantee,
  permission: string,
  actorUserId?: string,
): Promise<AclEntry> {
  const { userId, groupId, targetName } = grantee;
  if (!userId && !groupId) {
    throw new Error("Either userId or groupId must be provided");
  }

  if (groupId && !GROUP_NAME_PATTERN.test(groupId)) {
    throw new Error("Invalid group name");
  }

  const entry = await invoke<CoreAclEntry>(
    store,
    "acl.grant",
    { resourceType, resourceId, userId, groupId, permission, targetName },
    actorOf(actorUserId),
  );

  forgetPermissions();
  return aclEntryFromCore(entry);
}

/**
 * Remove every grant that names `userId` directly, as when they leave a space.
 * Grants held by a group are the group's, and are left alone.
 */
export async function revokeAllUserGrants(
  store: SpaceStore,
  userId: string,
  actorUserId?: string,
  targetName?: string,
): Promise<AclEntry[]> {
  const removed = await invoke<CoreAclEntry[]>(
    store,
    "acl.revokeAllUserGrants",
    { userId, targetName },
    actorOf(actorUserId),
  );

  forgetPermissions();
  return removed.map(aclEntryFromCore);
}

/** An empty `grantee` revokes every grant on the resource. */
export async function revokePermission(
  store: SpaceStore,
  resourceType: ResourceType,
  resourceId: string,
  grantee: AclGrantee,
  actorUserId?: string,
): Promise<boolean> {
  const { userId, groupId, targetName } = grantee;

  await invoke(
    store,
    "acl.revoke",
    { resourceType, resourceId, userId, groupId, targetName },
    actorOf(actorUserId),
  );

  forgetPermissions();
  return true;
}

/**
 * The user a token acts for, or null for any other principal — `kind` is what
 * marks the row, and a person's id matches nothing. A share link answers null
 * by not being a token: it outlives whoever minted it, so its issuer bounds
 * nothing.
 *
 * The one identity a decision cannot be handed, since which row carries the
 * token is only known once `acl` has been read; {@link resolveIdentity} keeps it
 * to one resolution per request.
 */
async function tokenIssuer(
  platform: Platform,
  spaceId: string,
  principalId: string,
): Promise<ResolvedIdentity | null> {
  // Only a credential's id can name a token row. That is the one thing its
  // shape says for certain, and it saves a database round trip on every
  // decision a person makes.
  if (!principalId.startsWith("token_")) return null;

  const createdBy = await invoke<string | null>(spaceId, "acl.tokenIssuerId", {
    principalId,
  });

  if (!createdBy) return null;
  return await resolveIdentity(platform, createdBy);
}

/**
 * What the issuer may currently do where a token grant on this resource sits:
 * documents by their access to that document, the rest by their space role.
 */
export async function issuerRole(
  platform: Platform,
  spaceId: string,
  issuer: ResolvedIdentity,
  resourceType: ResourceType,
  resourceId: string,
): Promise<string | undefined> {
  const entry =
    resourceType === ResourceType.DOCUMENT
      ? await getDocumentPermission(
          platform,
          spaceId,
          resourceId,
          principalOf(issuer),
          issuer.groups,
        )
      : await getPermission(
          platform,
          spaceId,
          ResourceType.SPACE,
          spaceId,
          principalOf(issuer),
          issuer.groups,
        );

  return entry?.permission;
}

/**
 * Cap a token row at what its issuer holds today, so a demotion takes the tokens
 * that issuer minted down with it. `createdBy` is what marks a row as delegated;
 * an ordinary grant, including one reached through a group, passes untouched, as
 * does a share link — see {@link tokenIssuer}.
 */
async function capRowsToIssuer<T extends AclRow>(
  platform: Platform,
  spaceId: string,
  resourceType: ResourceType,
  rows: T[],
): Promise<T[]> {
  if (!rows.some((row) => row.createdBy)) return rows;

  // Resolving an issuer's role is expensive — a full permission resolution over
  // a document's ancestors. Rows commonly share an issuer, and outside DOCUMENT
  // the answer does not depend on the resource at all, so hold it for the call.
  const roleByKey = new Map<string, string | undefined>();

  const capped: T[] = [];
  for (const row of rows) {
    if (!row.createdBy || row.kind === AclKind.LINK || !isPermission(row.permission)) {
      capped.push(row);
      continue;
    }

    const key =
      resourceType === ResourceType.DOCUMENT
        ? `${row.createdBy}\0${row.resourceId}`
        : row.createdBy;
    let cap: string | undefined;
    if (roleByKey.has(key)) {
      cap = roleByKey.get(key);
    } else {
      cap = await issuerRole(
        platform,
        spaceId,
        await resolveIdentity(platform, row.createdBy),
        resourceType,
        row.resourceId,
      );
      roleByKey.set(key, cap);
    }

    // The issuer holds nothing here, so the grant delegates nothing.
    if (!isPermission(cap)) continue;

    capped.push({ ...row, permission: weakerPermission(row.permission, cap) });
  }

  return capped;
}

/** Intersect two resource scopes, where null means "unrestricted". */
function intersectScopes(a: string[] | null, b: string[] | null): string[] | null {
  if (a === null) return b;
  if (b === null) return a;
  const allowed = new Set(b);
  return a.filter((id) => allowed.has(id));
}

/** The cache key a decision on one resource and principal is held under. */
function permissionKey(
  spaceId: string,
  resourceType: ResourceType,
  resourceId: string,
  userId: string,
  groups: string[],
): string {
  return `acl:permission:${spaceId}\0${resourceType}\0${resourceId}\0${userId}\0${groups
    .slice()
    .sort()
    .join("\0")}`;
}

/** Drop every decision held for this request, after a grant or a revoke. */
function forgetPermissions(): void {
  requestScope.forgetPrefix("acl:");
}

export function getPermission(
  platform: Platform,
  spaceId: string,
  resourceType: ResourceType,
  resourceId: string,
  userId: string,
  userGroups?: string[],
): Promise<AclEntry | null> {
  // Always include "public" in group checks to support public access
  const effectiveGroups =
    userGroups && userGroups.length > 0 ? userGroups : [PUBLIC_GROUP];
  // One request asks the same question several times: a guard checks the space
  // role and the route then resolves what that role reaches. Hold the answer
  // for the request rather than paying a remote round trip again.
  return requestScope.memoize(
    permissionKey(spaceId, resourceType, resourceId, userId, effectiveGroups),
    () =>
      readPermission(
        platform,
        spaceId,
        resourceType,
        resourceId,
        userId,
        effectiveGroups,
      ),
  );
}

async function readPermission(
  platform: Platform,
  spaceId: string,
  resourceType: ResourceType,
  resourceId: string,
  userId: string,
  effectiveGroups: string[],
): Promise<AclEntry | null> {
  // One read for both the user's own grant and the grants held by the groups
  // they are in.
  const rows = await invoke<CoreAclRow[]>(spaceId, "acl.listLiveGrantsOn", {
    resourceType,
    resourceId,
    userId,
    groups: effectiveGroups,
  });

  return bestAclEntry(
    await capRowsToIssuer(platform, spaceId, resourceType, rows.map(fromCoreRow)),
  );
}

/** The strongest of these ACL rows, as an entry. Null when there are none. */
function bestAclEntry(rows: Array<AclRow | AclEntry>): AclEntry | null {
  const result = strongestGrant(rows, (row) => row.permission);
  if (!result) return null;

  return {
    resourceType: result.resourceType,
    resourceId: result.resourceId,
    userId: result.userId || undefined,
    groupId: result.groupId || undefined,
    permission: result.permission,
    createdAt: new Date(result.createdAt),
    updatedAt: new Date(result.updatedAt),
  };
}

async function getBestPermissionForResourceIds(
  platform: Platform,
  spaceId: string,
  resourceType: ResourceType,
  resourceIds: string[],
  userId: string,
  userGroups?: string[],
): Promise<AclEntry | null> {
  if (resourceIds.length === 0) return null;

  const effectiveGroups =
    userGroups && userGroups.length > 0 ? userGroups : [PUBLIC_GROUP];

  const rows = await invoke<CoreAclRow[]>(spaceId, "acl.listLiveGrants", {
    resourceType,
    resourceIds,
    userId,
    groups: effectiveGroups,
  });

  return bestAclEntry(
    await capRowsToIssuer(platform, spaceId, resourceType, rows.map(fromCoreRow)),
  );
}

/**
 * Walk the `parent_id` chain in SQLite rather than in this process.
 *
 * Every document decision needs the tree above the document, and reading the
 * table to find four rows is the whole cost of one on a large space: at 30k
 * documents the scan this replaces measured ~51ms, against ~0.15ms here. The
 * recursion seeks `document.id`, which is the primary key, so depth is what it
 * costs rather than size.
 *
 * `UNION` rather than `UNION ALL`: it drops rows already seen, which is what
 * terminates the walk if `parent_id` ever forms a cycle. Foreign keys do not
 * rule one out — `A -> B -> A` satisfies them both — and the walk this replaced
 * carried its own `seen` set for the same reason.
 */
async function getDocumentAncestorIds(
  platform: Platform,
  spaceId: string,
  documentId: string,
): Promise<string[]> {
  return await invoke<string[]>(spaceId, "acl.documentAncestorIds", { documentId });
}

/**
 * The other direction, and the same trade: `document_parent_id_idx` carries the
 * recursion, so a subtree costs its own size rather than the space's.
 *
 * The roots are returned whether or not they exist, which is what the walk this
 * replaced did — they arrive from `acl` rows, and a grant on a since-deleted
 * document must not quietly widen to nothing.
 */
async function getDocumentDescendantIds(
  platform: Platform,
  spaceId: string,
  rootIds: string[],
): Promise<Set<string>> {
  const descendants = new Set(rootIds);
  if (rootIds.length === 0) return descendants;

  const rows = await invoke<string[]>(spaceId, "acl.documentDescendantIds", { rootIds });

  for (const id of rows) descendants.add(id);
  return descendants;
}

/**
 * The categories these documents belong to, through their `category` or
 * `collection` property. One join rather than reading the slugs and then
 * looking the categories up, since each of those is a round trip.
 */
async function getCategoryIdsForDocumentIds(
  platform: Platform,
  spaceId: string,
  documentIds: string[],
): Promise<string[]> {
  return await invoke<string[]>(spaceId, "acl.categoryIdsForDocumentIds", {
    documentIds,
  });
}

async function getDocumentIdsForCategoryRoots(
  platform: Platform,
  spaceId: string,
  categoryIds: string[],
): Promise<Set<string>> {
  const ids = new Set<string>();
  if (categoryIds.length === 0) return ids;

  const documentIds = await invoke<string[]>(spaceId, "acl.documentIdsForCategoryRoots", {
    categoryIds,
  });
  for (const id of documentIds) ids.add(id);
  return ids;
}

export async function listPermissions(
  store: SpaceStore,
  resourceType: ResourceType,
  resourceId: string,
): Promise<AclEntry[]> {
  const results = await invoke<CoreAclEntry[]>(store, "access.list", {
    resourceType,
    resourceId,
  });

  return results.map(aclEntryFromCore);
}

/** One grant that reaches a document, and how it gets there. */
export interface DocumentAccessGrant {
  resourceType: string;
  resourceId: string;
  /** The grant is on an ancestor page, a category, or the space — not this page. */
  inherited: boolean;
  /** Page title or category name of the resource the grant sits on. */
  resourceLabel?: string;
  permission: string;
  createdAt: Date;
}

/** One grantee's effective access to a document. */
export interface DocumentAccessEntry {
  userId?: string;
  groupId?: string;
  /** Effective role on the document, resolved as `hasPermission` resolves it. */
  permission: string;
  /** The grant that decides `permission`. */
  via: DocumentAccessGrant;
  grants: DocumentAccessGrant[];
}

/**
 * Everyone who can reach a document, with the grant that gets them there.
 *
 * Mirrors the document branch of `hasPermission`: a direct, tree (this page or
 * any ancestor) or category grant decides the role, and only a grantee with
 * none of those falls back to their space role.
 */
export async function listDocumentAccess(
  platform: Platform,
  spaceId: string,
  documentId: string,
): Promise<DocumentAccessEntry[]> {
  const results = await invoke<CoreDocumentAccessEntry[]>(spaceId, "access.document", {
    documentId,
  });

  return results.map((entry) => ({
    ...entry,
    via: fromCoreGrant(entry.via),
    grants: entry.grants.map(fromCoreGrant),
  }));
}

/** A grant as the core serialises it: its timestamp is Unix seconds. */
type CoreDocumentAccessGrant = Omit<DocumentAccessGrant, "createdAt"> & {
  createdAt: number;
};

/** An access entry as the core serialises it. */
type CoreDocumentAccessEntry = Omit<DocumentAccessEntry, "via" | "grants"> & {
  via: CoreDocumentAccessGrant;
  grants: CoreDocumentAccessGrant[];
};

function fromCoreGrant(grant: CoreDocumentAccessGrant): DocumentAccessGrant {
  return { ...grant, createdAt: new Date(grant.createdAt * 1000) };
}

/** List every role grant in a space, including resource-scoped grants. */
export async function listAllRolePermissions(store: SpaceStore): Promise<AclEntry[]> {
  const results = await invoke<CoreAclEntry[]>(store, "acl.listAllRolePermissions");

  return results.map(aclEntryFromCore);
}

export async function listUserPermissions(
  platform: Platform,
  spaceId: string,
  userId: string,
  userGroups?: string[],
  resourceType?: ResourceType,
): Promise<AclEntry[]> {
  const results = await invoke<CoreAclEntry[]>(spaceId, "acl.listUserPermissions", {
    userId,
    groups: userGroups ?? [],
    resourceType,
  });

  return results.map(aclEntryFromCore);
}

/**
 * Whether the user (directly or via group) holds any ACL grant scoped to a
 * document, document tree, or category within this space. Used to make a
 * space visible/viewable to members who only have resource-scoped access,
 * without granting them any space-wide permission.
 */
export async function hasAnyResourceScopedAccess(
  platform: Platform,
  spaceId: string,
  userId: string,
  userGroups?: string[],
): Promise<boolean> {
  const row = await invoke<{ resourceType: string; resourceId: string } | null>(
    spaceId,
    "acl.findResourceScopedGrant",
    { userId, groups: userGroups ?? [] },
  );

  if (!row) return false;

  // A token reaches a space only as far as its issuer still does. The question
  // is whether the issuer can still reach the resource this token was granted
  // on — not whether the issuer happens to hold a resource-scoped grant of
  // their own. An owner holds a space row and no document row, and still
  // plainly outranks a document-scoped token they minted.
  const issuer = await tokenIssuer(platform, spaceId, userId);
  if (issuer) {
    const cap = await issuerRole(
      platform,
      spaceId,
      issuer,
      row.resourceType as ResourceType,
      row.resourceId,
    );
    return isPermission(cap);
  }

  return true;
}

/**
 * The role a user effectively holds on one document: the best of its direct,
 * tree, category and space grants. Grants add up so a narrow one cannot demote
 * someone — sharing a document as viewer would otherwise lock out its owner.
 */
export function getDocumentPermission(
  platform: Platform,
  spaceId: string,
  documentId: string,
  userId: string,
  userGroups?: string[],
): Promise<AclEntry | null> {
  const effectiveGroups =
    userGroups && userGroups.length > 0 ? userGroups : [PUBLIC_GROUP];
  // A route commonly asks twice — once to admit the read, again for a feature
  // on the same document — and each answer is four reads.
  return requestScope.memoize(
    `acl:document:${spaceId}\0${documentId}\0${userId}\0${effectiveGroups
      .slice()
      .sort()
      .join("\0")}`,
    () => readDocumentPermission(platform, spaceId, documentId, userId, effectiveGroups),
  );
}

async function readDocumentPermission(
  platform: Platform,
  spaceId: string,
  documentId: string,
  userId: string,
  userGroups: string[],
): Promise<AclEntry | null> {
  // The ancestors are one read the other three branches depend on; once they
  // are known, direct, tree, category and space are independent, so a document
  // decision costs three round trips rather than one per branch.
  const treeResourceIds = [
    documentId,
    ...(await getDocumentAncestorIds(platform, spaceId, documentId)),
  ];

  const [directPermission, treePermission, categoryPermission, spacePermission] =
    await Promise.all([
      getPermission(
        platform,
        spaceId,
        ResourceType.DOCUMENT,
        documentId,
        userId,
        userGroups,
      ),
      getBestPermissionForResourceIds(
        platform,
        spaceId,
        ResourceType.DOCUMENT_TREE,
        treeResourceIds,
        userId,
        userGroups,
      ),
      getCategoryIdsForDocumentIds(platform, spaceId, treeResourceIds).then((ids) =>
        getBestPermissionForResourceIds(
          platform,
          spaceId,
          ResourceType.CATEGORY,
          ids,
          userId,
          userGroups,
        ),
      ),
      getPermission(platform, spaceId, ResourceType.SPACE, spaceId, userId, userGroups),
    ]);

  return bestAclEntry(
    [directPermission, treePermission, categoryPermission, spacePermission].filter(
      (entry): entry is AclEntry => !!entry,
    ),
  );
}

export async function hasPermission(
  platform: Platform,
  spaceId: string,
  resourceType: ResourceType,
  resourceId: string,
  userId: string,
  requiredPermission: Permission,
  userGroups?: string[],
): Promise<boolean> {
  if (isNoAuthMode() && userId === LOCAL_USER_ID) {
    return true;
  }

  if (resourceType === ResourceType.DOCUMENT) {
    // A space-wide role already reaches every document in the space, and a
    // narrower grant can only add to it (the resolution takes the strongest),
    // so it decides the question without walking the document's ancestors,
    // tree, categories and direct ACL rows. This is most document requests.
    const spacePermission = await getPermission(
      platform,
      spaceId,
      ResourceType.SPACE,
      spaceId,
      userId,
      userGroups,
    );
    if (
      spacePermission &&
      meetsPermissionLevel(spacePermission.permission, requiredPermission)
    ) {
      return true;
    }

    const documentPermission = await getDocumentPermission(
      platform,
      spaceId,
      resourceId,
      userId,
      userGroups,
    );

    return !!(
      documentPermission &&
      meetsPermissionLevel(documentPermission.permission, requiredPermission)
    );
  }

  const userPermission = await getPermission(
    platform,
    spaceId,
    resourceType,
    resourceId,
    userId,
    userGroups,
  );

  if (!userPermission) {
    // Extensions and categories fall back to space-level permission, as
    // documents do through `getDocumentPermission`: a grant on the space
    // reaches what the space contains. Every principal, so a space-scoped
    // token and the `public` group reach a category at their own level —
    // never above it, since the space grant is still level-checked below.
    if (
      resourceType === ResourceType.EXTENSION ||
      resourceType === ResourceType.CATEGORY
    ) {
      const spacePermission = await getPermission(
        platform,
        spaceId,
        ResourceType.SPACE,
        spaceId,
        userId,
        userGroups,
      );

      if (
        spacePermission &&
        meetsPermissionLevel(spacePermission.permission, requiredPermission)
      ) {
        return true;
      }
    }

    return false;
  }

  return meetsPermissionLevel(userPermission.permission, requiredPermission);
}

/**
 * Whether this identity holds a feature. An ACL entry of resourceType
 * `feature` grants or denies it outright; with none, the space role's defaults
 * decide.
 *
 * @param documentId Resolve the fallback against this document's role instead of
 *   the space role, since a document- or tree-level share carries no space role.
 *   The answer is then only meaningful for that document.
 *
 * @example
 * // Check if user can comment
 * const canComment = await hasFeature(spaceId, Feature.COMMENT, identity);
 *
 * // Grant commenting to a specific group
 * await grantFeature(spaceId, Feature.COMMENT, { groupId: "viewers" });
 */
export async function hasFeature(
  platform: Platform,
  spaceId: string,
  feature: Feature,
  identity: ResolvedIdentity,
  documentId?: string,
): Promise<boolean> {
  const userId = principalOf(identity);
  if (isNoAuthMode() && userId === LOCAL_USER_ID) {
    return true;
  }

  // Features do not pass through `decideAccess`, so the instance-admin rule has
  // to be repeated here: an admin who can read a document but not its history
  // would only have to click "gain access" to get it, which makes the refusal
  // inconsistent rather than protective.
  if (identity.isInstanceAdmin) {
    return true;
  }

  // A token holds a feature only for as long as its issuer does.
  const issuer = await tokenIssuer(platform, spaceId, userId);
  if (issuer && !(await hasFeature(platform, spaceId, feature, issuer, documentId))) {
    return false;
  }

  const grants = await invoke<{
    user: CoreAclRow | null;
    group: CoreAclRow | null;
  }>(spaceId, "acl.listLiveFeatureGrants", {
    feature,
    userId,
    groups: identity.groups,
  });

  if (grants.user) {
    return grants.user.permission !== "denied";
  }

  if (grants.group) {
    return grants.group.permission !== "denied";
  }

  // Fall back to defaults based on permission level
  const role = documentId
    ? await getDocumentPermission(platform, spaceId, documentId, userId, identity.groups)
    : await getPermission(
        platform,
        spaceId,
        ResourceType.SPACE,
        spaceId,
        userId,
        identity.groups,
      );
  return resolveFeature(role?.permission, feature);
}

/**
 * Grant a feature to a user or group.
 *
 * @example
 * // Grant commenting to a specific user
 * await grantFeature(spaceId, Feature.COMMENT, { userId });
 *
 * // Grant history viewing to all viewers
 * await grantFeature(spaceId, Feature.VIEW_HISTORY, { groupId: "viewers" });
 */
export async function grantFeature(
  platform: Platform,
  spaceId: string,
  feature: Feature,
  grantee: AclGrantee,
  actorUserId?: string,
): Promise<AclEntry> {
  const entry = await invoke<CoreAclEntry>(
    spaceId,
    "acl.grantFeature",
    { feature, ...grantee },
    actorOf(actorUserId),
  );
  forgetPermissions();
  return aclEntryFromCore(entry);
}

/**
 * Deny a feature from a user or group (explicit deny).
 *
 * @example
 * // Deny commenting for a specific user
 * await denyFeature(spaceId, Feature.COMMENT, { userId });
 */
export async function denyFeature(
  platform: Platform,
  spaceId: string,
  feature: Feature,
  grantee: AclGrantee,
  actorUserId?: string,
): Promise<AclEntry> {
  const entry = await invoke<CoreAclEntry>(
    spaceId,
    "acl.denyFeature",
    { feature, ...grantee },
    actorOf(actorUserId),
  );
  forgetPermissions();
  return aclEntryFromCore(entry);
}

/**
 * Remove explicit feature grant/deny (reverts to default behaviour).
 *
 * @example
 * await revokeFeature(spaceId, Feature.COMMENT, { userId });
 */
export async function revokeFeature(
  platform: Platform,
  spaceId: string,
  feature: Feature,
  grantee: AclGrantee,
  actorUserId?: string,
): Promise<boolean> {
  const revoked = await invoke<boolean>(
    spaceId,
    "acl.revokeFeature",
    { feature, ...grantee },
    actorOf(actorUserId),
  );
  forgetPermissions();
  return revoked;
}

/**
 * List all feature permissions for a space.
 */
export async function listFeaturePermissions(store: SpaceStore): Promise<AclEntry[]> {
  const results = await invoke<CoreAclEntry[]>(store, "acl.listFeaturePermissions");

  return results.map(aclEntryFromCore);
}

/** Live grants of one resource type for a principal and the groups it carries. */
function listGrantLevels(
  spaceId: string,
  resourceType: ResourceType,
  userId: string,
  groups: string[],
): Promise<Array<{ resourceId: string; permission: string }>> {
  return invoke(spaceId, "acl.listGrantLevels", { resourceType, userId, groups });
}

/** As below, before a token's issuer is applied. */
async function resolveAccessibleResources(
  platform: Platform,
  spaceId: string,
  identity: ResolvedIdentity,
  resourceType: ResourceType,
  minPermission?: Permission,
): Promise<string[] | null> {
  const userId = principalOf(identity);
  // Same bypass as hasPermission(): the local user holds no ACL rows in a space
  // it did not create, and without this every such space reads as empty.
  if (isNoAuthMode() && userId === LOCAL_USER_ID) {
    return null;
  }

  // Same rule as every other group query here: no groups resolves against the
  // public group, so a credential reaches world-readable resources in a listing
  // exactly as it does in a direct read.
  const effectiveGroups = identity.groups.length > 0 ? identity.groups : [PUBLIC_GROUP];
  const validPermissions = minPermission ? permissionsAtLeast(minPermission) : null;

  // Space-level permission implies access to all resources in the space that
  // have no per-resource ACL restrictions (same fallback as hasPermission()).
  // Return null to signal "all accessible" — callers treat null like a job token.
  //
  // Only when that role actually reaches `minPermission`, though: a viewer asked
  // for what they can edit reaches no resource space-wide, and answering
  // "unrestricted" would both over-report them and, for a token, erase the
  // issuer intersection that caps it in listAccessibleResources().
  const spacePerm = await getPermission(
    platform,
    spaceId,
    ResourceType.SPACE,
    spaceId,
    userId,
    effectiveGroups,
  );
  if (
    spacePerm &&
    (!minPermission || meetsPermissionLevel(spacePerm.permission, minPermission))
  ) {
    return null;
  }

  const allowed = (row: { permission: string }) =>
    !validPermissions || validPermissions.includes(row.permission);

  const results = (await listGrantLevels(spaceId, resourceType, userId, effectiveGroups))
    .filter(allowed)
    .map((row) => ({ resourceId: row.resourceId }));

  if (resourceType === ResourceType.DOCUMENT) {
    const treeRoots = (
      await listGrantLevels(spaceId, ResourceType.DOCUMENT_TREE, userId, effectiveGroups)
    )
      .filter(allowed)
      .map((row) => row.resourceId);

    const descendantIds = await getDocumentDescendantIds(platform, spaceId, treeRoots);

    results.push(...Array.from(descendantIds).map((resourceId) => ({ resourceId })));
  }

  if (resourceType === ResourceType.DOCUMENT) {
    const categoryRoots = (
      await listGrantLevels(spaceId, ResourceType.CATEGORY, userId, effectiveGroups)
    )
      .filter(allowed)
      .map((row) => row.resourceId);

    const categoryDocumentIds = await getDocumentIdsForCategoryRoots(
      platform,
      spaceId,
      categoryRoots,
    );

    results.push(
      ...Array.from(categoryDocumentIds).map((resourceId) => ({ resourceId })),
    );
  }

  // Deduplicate resource IDs
  return [...new Set(results.map((r) => r.resourceId))];
}

/**
 * Resources this identity can reach at `minPermission`, `null` for unrestricted.
 * A token reaches the intersection of its own scope and its issuer's, which caps
 * the level too: both passes filter at `minPermission`, so a resource survives
 * only where the weaker of the two reaches it.
 */
export async function listAccessibleResources(
  platform: Platform,
  spaceId: string,
  identity: ResolvedIdentity,
  resourceType: ResourceType,
  minPermission?: Permission,
): Promise<string[] | null> {
  const own = await resolveAccessibleResources(
    platform,
    spaceId,
    identity,
    resourceType,
    minPermission,
  );

  const issuer = await tokenIssuer(platform, spaceId, principalOf(identity));
  if (!issuer) return own;

  return intersectScopes(
    own,
    await resolveAccessibleResources(
      platform,
      spaceId,
      issuer,
      resourceType,
      minPermission,
    ),
  );
}

/**
 * Filter `resourceIds` down to those the user can read, mirroring
 * `hasPermission` semantics in bulk (one query instead of N):
 *  - a resource with NO ACL row applicable to the user falls back to the
 *    caller's space-level role — callers must have already verified the user
 *    holds at least `minPermission` on the space;
 *  - a resource WITH applicable rows is readable only when the best of those
 *    rows is at least `minPermission` (so explicit "denied"-style entries hide
 *    it);
 *  - a viewer carrying a `documentScope` holds no space-wide role, so that
 *    fallback would grant them everything: the scope is an allowlist and
 *    nothing outside it is readable.
 */
async function resolveReadableResources(
  platform: Platform,
  spaceId: string,
  resourceType: ResourceType,
  resourceIds: string[],
  viewer: AclViewer,
  minPermission: Permission = Permission.VIEWER,
  /**
   * Whether a resource with no ACL row of its own falls back to the viewer's
   * space role. True for a caller who has already been verified to hold
   * `minPermission` on the space — which is every caller but the token pass
   * below, where the issuer is resolved here rather than at the route.
   */
  spaceFallback = true,
): Promise<Set<string>> {
  const { userId, userGroups } = viewer;
  if (isNoAuthMode() && userId === LOCAL_USER_ID) {
    return new Set(resourceIds);
  }

  const scope =
    resourceType === ResourceType.DOCUMENT && viewer.documentScope
      ? new Set(viewer.documentScope)
      : null;

  const effectiveGroups =
    userGroups && userGroups.length > 0 ? userGroups : [PUBLIC_GROUP];

  const rows = await listGrantLevels(spaceId, resourceType, userId, effectiveGroups);

  const bestLevel = new Map<string, number>();
  for (const row of rows) {
    const level = permissionLevel(row.permission);
    const previous = bestLevel.get(row.resourceId);
    if (previous === undefined || level > previous) {
      bestLevel.set(row.resourceId, level);
    }
  }

  let parentById: Map<string, string | null> | null = null;
  let treeBestLevel: Map<string, number> | null = null;
  let categoryDocumentBestLevel: Map<string, number> | null = null;

  if (resourceType === ResourceType.DOCUMENT) {
    const treeRows = await listGrantLevels(
      spaceId,
      ResourceType.DOCUMENT_TREE,
      userId,
      effectiveGroups,
    );

    treeBestLevel = new Map<string, number>();
    for (const row of treeRows) {
      const level = permissionLevel(row.permission);
      const previous = treeBestLevel.get(row.resourceId);
      if (previous === undefined || level > previous) {
        treeBestLevel.set(row.resourceId, level);
      }
    }

    // Only a tree grant is inherited by walking up, so without one the walk is skipped.
    if (treeBestLevel.size > 0) {
      const parents = await invoke<Record<string, string | null>>(
        spaceId,
        "acl.documentParentMap",
      );
      parentById = new Map(Object.entries(parents));
    }

    const categoryRows = await listGrantLevels(
      spaceId,
      ResourceType.CATEGORY,
      userId,
      effectiveGroups,
    );

    // Expanded per permission level rather than per grant: the expansion walks
    // the category tree and every document's properties, and only the level a
    // root was granted at matters to the result. That is at most one walk per
    // level in the hierarchy instead of one per grant.
    const rootsByLevel = new Map<number, string[]>();
    for (const row of categoryRows) {
      const level = permissionLevel(row.permission);
      const roots = rootsByLevel.get(level) ?? [];
      roots.push(row.resourceId);
      rootsByLevel.set(level, roots);
    }

    categoryDocumentBestLevel = new Map<string, number>();
    for (const [level, roots] of rootsByLevel) {
      const categoryDocumentIds = await getDocumentIdsForCategoryRoots(
        platform,
        spaceId,
        roots,
      );
      for (const documentId of categoryDocumentIds) {
        const previous = categoryDocumentBestLevel.get(documentId);
        if (previous === undefined || level > previous) {
          categoryDocumentBestLevel.set(documentId, level);
        }
      }
    }
  }

  const readable = new Set<string>();
  for (const id of resourceIds) {
    if (scope && !scope.has(id)) continue;
    let level = bestLevel.get(id);

    if (parentById && treeBestLevel) {
      const seen = new Set<string>();
      let current: string | null | undefined = id;
      while (current && !seen.has(current)) {
        seen.add(current);
        const treeLevel = treeBestLevel.get(current);
        if (treeLevel !== undefined && (level === undefined || treeLevel > level)) {
          level = treeLevel;
        }
        current = parentById.get(current);
      }
    }

    const categoryLevel = categoryDocumentBestLevel?.get(id);
    if (categoryLevel !== undefined && (level === undefined || categoryLevel > level)) {
      level = categoryLevel;
    }

    if (level === undefined ? spaceFallback : level >= permissionLevel(minPermission)) {
      readable.add(id);
    }
  }
  return readable;
}

/** As above, and for a token also passed through its issuer. */
export async function filterReadableResources(
  platform: Platform,
  spaceId: string,
  resourceType: ResourceType,
  resourceIds: string[],
  viewer: AclViewer,
  minPermission: Permission = Permission.VIEWER,
): Promise<Set<string>> {
  const own = await resolveReadableResources(
    platform,
    spaceId,
    resourceType,
    resourceIds,
    viewer,
    minPermission,
  );

  const issuer = await tokenIssuer(platform, spaceId, viewer.userId);
  if (!issuer) return own;

  // Nothing verified the issuer's space role before this, so the fallback only
  // applies where it would have held: a resource with no row of its own is
  // theirs to read exactly when their space role already meets the bar.
  const issuerSpaceRole = await getPermission(
    platform,
    spaceId,
    ResourceType.SPACE,
    spaceId,
    principalOf(issuer),
    issuer.groups,
  );

  // Re-filtering `own` rather than intersecting keeps the result a subset.
  return resolveReadableResources(
    platform,
    spaceId,
    resourceType,
    [...own],
    { userId: principalOf(issuer), userGroups: issuer.groups },
    minPermission,
    meetsPermissionLevel(issuerSpaceRole?.permission, minPermission),
  );
}

/**
 * Everyone granted access to a document, document tree, or category in this
 * space, as ids to resolve elsewhere: userIds directly, groupIds for the
 * grants that name a group. Used to resolve display names for people who hold
 * only a resource-scoped grant — they appear nowhere
 * `getSpaceMembersWithGroups` (space-level only) looks, and a whole team can
 * reach a space through one group grant on a category.
 */
export async function getResourceScopedGrantees(
  platform: Platform,
  spaceId: string,
): Promise<{ userIds: Set<string>; groupIds: Set<string> }> {
  const grantees = await invoke<{ userIds: string[]; groupIds: string[] }>(
    spaceId,
    "acl.getResourceScopedGrantees",
  );

  return {
    userIds: new Set(grantees.userIds),
    groupIds: new Set(grantees.groupIds),
  };
}
