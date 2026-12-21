import { principalOf, type ResolvedIdentity, resolveIdentity } from "#acl/identity.ts";
import {
  AclKind,
  type AclViewer,
  type Feature,
  isPermission,
  meetsPermissionLevel,
  needsDocumentFilter,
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
import type { AclEntry, AclGrantee, AclRow, DocumentAccessGrant } from "#core/types.ts";
import type { SpaceStore } from "#db/client/store.ts";
import type { Platform } from "#platform/platform.ts";
import { requestScope } from "#utils/requestScope.ts";

function actorOf(userId?: string): CoreActor | undefined {
  return userId ? { userId } : undefined;
}

export async function revokeAllUserGrants(
  store: SpaceStore,
  userId: string,
  actorUserId?: string,
  targetName?: string,
): Promise<AclEntry[]> {
  const removed = await invoke(
    store,
    "acl.revokeAllUserGrants",
    { userId, targetName },
    actorOf(actorUserId),
  );

  forgetPermissions();
  return removed;
}

async function tokenIssuer(
  platform: Platform,
  spaceId: string,
  principalId: string,
): Promise<ResolvedIdentity | null> {
  if (!principalId.startsWith("token_")) return null;

  const createdBy = await invoke(spaceId, "acl.tokenIssuerId", {
    principalId,
  });

  if (!createdBy) return null;
  return await resolveIdentity(platform, createdBy);
}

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

async function capRowsToIssuer<T extends AclRow>(
  platform: Platform,
  spaceId: string,
  resourceType: ResourceType,
  rows: T[],
): Promise<T[]> {
  if (!rows.some((row) => row.createdBy)) return rows;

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

    if (!isPermission(cap)) continue;

    capped.push({ ...row, permission: weakerPermission(row.permission, cap) });
  }

  return capped;
}

function intersectScopes(a: string[] | null, b: string[] | null): string[] | null {
  if (a === null) return b;
  if (b === null) return a;
  const allowed = new Set(b);
  return a.filter((id) => allowed.has(id));
}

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
  const effectiveGroups =
    userGroups && userGroups.length > 0 ? userGroups : [PUBLIC_GROUP];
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
  const rows = await invoke(spaceId, "acl.listLiveGrantsOn", {
    resourceType,
    resourceId,
    userId,
    groups: effectiveGroups,
  });

  return bestAclEntry(await capRowsToIssuer(platform, spaceId, resourceType, rows));
}

function bestAclEntry(rows: Array<AclRow | AclEntry>): AclEntry | null {
  const result = strongestGrant(rows, (row) => row.permission);
  if (!result) return null;

  return {
    resourceType: result.resourceType,
    resourceId: result.resourceId,
    userId: result.userId || undefined,
    groupId: result.groupId || undefined,
    permission: result.permission,
    createdAt: result.createdAt,
    updatedAt: result.updatedAt,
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

  const rows = await invoke(spaceId, "acl.listLiveGrants", {
    resourceType,
    resourceIds,
    userId,
    groups: effectiveGroups,
  });

  return bestAclEntry(await capRowsToIssuer(platform, spaceId, resourceType, rows));
}

async function getDocumentAncestorIds(
  platform: Platform,
  spaceId: string,
  documentId: string,
): Promise<string[]> {
  return invoke(spaceId, "acl.documentAncestorIds", { documentId });
}

async function getDocumentDescendantIds(
  platform: Platform,
  spaceId: string,
  rootIds: string[],
): Promise<Set<string>> {
  const descendants = new Set(rootIds);
  if (rootIds.length === 0) return descendants;

  const rows = await invoke(spaceId, "acl.documentDescendantIds", { rootIds });

  for (const id of rows) descendants.add(id);
  return descendants;
}

async function getCategoryIdsForDocumentIds(
  platform: Platform,
  spaceId: string,
  documentIds: string[],
): Promise<string[]> {
  return invoke(spaceId, "acl.categoryIdsForDocumentIds", {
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

  const documentIds = await invoke(spaceId, "acl.documentIdsForCategoryRoots", {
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
  return invoke(store, "access.list", {
    resourceType,
    resourceId,
  });
}

export interface DocumentAccessEntry {
  userId?: string;
  groupId?: string;
  permission: string;
  via: DocumentAccessGrant;
  grants: DocumentAccessGrant[];
}

export async function listDocumentAccess(
  platform: Platform,
  spaceId: string,
  documentId: string,
): Promise<DocumentAccessEntry[]> {
  const results = await invoke(spaceId, "access.document", { documentId });

  const entries: DocumentAccessEntry[] = [];
  for (const entry of results) {
    const grants = entry.grants.filter((grant) => isPermission(grant.permission));
    const via = strongestGrant(grants, (grant) => grant.permission);
    if (!via) continue;
    entries.push({
      userId: entry.userId,
      groupId: entry.groupId,
      permission: via.permission,
      via,
      grants,
    });
  }
  return entries;
}

export async function listAllRolePermissions(store: SpaceStore): Promise<AclEntry[]> {
  return invoke(store, "acl.listAllRolePermissions");
}

export async function listUserPermissions(
  platform: Platform,
  spaceId: string,
  userId: string,
  userGroups?: string[],
  resourceType?: ResourceType,
): Promise<AclEntry[]> {
  return invoke(spaceId, "acl.listUserPermissions", {
    userId,
    groups: userGroups ?? [],
    resourceType,
  });
}

export async function hasAnyResourceScopedAccess(
  platform: Platform,
  spaceId: string,
  userId: string,
  userGroups?: string[],
): Promise<boolean> {
  const row = await invoke(spaceId, "acl.findResourceScopedGrant", {
    userId,
    groups: userGroups ?? [],
  });

  if (!row) return false;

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

function getDocumentPermission(
  platform: Platform,
  spaceId: string,
  documentId: string,
  userId: string,
  userGroups?: string[],
): Promise<AclEntry | null> {
  const effectiveGroups =
    userGroups && userGroups.length > 0 ? userGroups : [PUBLIC_GROUP];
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

  if (identity.isInstanceAdmin) {
    return true;
  }

  const issuer = await tokenIssuer(platform, spaceId, userId);
  if (issuer && !(await hasFeature(platform, spaceId, feature, issuer, documentId))) {
    return false;
  }

  const grants = await invoke(spaceId, "acl.listLiveFeatureGrants", {
    feature,
    userId,
    groups: identity.groups.length > 0 ? identity.groups : [PUBLIC_GROUP],
  });

  if (grants.user) {
    return grants.user.permission !== "denied";
  }

  if (grants.group) {
    return grants.group.permission !== "denied";
  }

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

export async function grantFeature(
  platform: Platform,
  spaceId: string,
  feature: Feature,
  grantee: AclGrantee,
  actorUserId?: string,
): Promise<AclEntry> {
  const entry = await invoke(
    spaceId,
    "acl.grant",
    {
      resourceType: ResourceType.FEATURE,
      resourceId: feature,
      permission: Permission.VIEWER,
      ...grantee,
    },
    actorOf(actorUserId),
  );
  forgetPermissions();
  return entry;
}

export async function denyFeature(
  platform: Platform,
  spaceId: string,
  feature: Feature,
  grantee: AclGrantee,
  actorUserId?: string,
): Promise<AclEntry> {
  const entry = await invoke(
    spaceId,
    "acl.grant",
    {
      resourceType: ResourceType.FEATURE,
      resourceId: feature,
      permission: "denied",
      ...grantee,
    },
    actorOf(actorUserId),
  );
  forgetPermissions();
  return entry;
}

export async function revokeFeature(
  platform: Platform,
  spaceId: string,
  feature: Feature,
  grantee: AclGrantee,
  actorUserId?: string,
): Promise<boolean> {
  const revoked = await invoke(
    spaceId,
    "acl.revoke",
    { resourceType: ResourceType.FEATURE, resourceId: feature, ...grantee },
    actorOf(actorUserId),
  );
  forgetPermissions();
  return revoked;
}

export async function listFeaturePermissions(store: SpaceStore): Promise<AclEntry[]> {
  return invoke(store, "acl.listFeaturePermissions");
}

function listGrantLevels(
  spaceId: string,
  resourceType: ResourceType,
  userId: string,
  groups: string[],
): Promise<Array<{ resourceId: string; permission: string }>> {
  return invoke(spaceId, "acl.listGrantLevels", { resourceType, userId, groups });
}

async function resolveAccessibleResources(
  platform: Platform,
  spaceId: string,
  identity: ResolvedIdentity,
  resourceType: ResourceType,
  minPermission?: Permission,
): Promise<string[] | null> {
  const userId = principalOf(identity);
  if (isNoAuthMode() && userId === LOCAL_USER_ID) {
    return null;
  }

  const effectiveGroups = identity.groups.length > 0 ? identity.groups : [PUBLIC_GROUP];
  const validPermissions = minPermission ? permissionsAtLeast(minPermission) : null;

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

  return [...new Set(results.map((r) => r.resourceId))];
}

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

async function resolveReadableResources(
  platform: Platform,
  spaceId: string,
  resourceType: ResourceType,
  resourceIds: string[],
  viewer: AclViewer,
  minPermission: Permission = Permission.VIEWER,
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

    if (treeBestLevel.size > 0) {
      const parents = await invoke(spaceId, "acl.documentParentMap");
      parentById = new Map(Object.entries(parents));
    }

    const categoryRows = await listGrantLevels(
      spaceId,
      ResourceType.CATEGORY,
      userId,
      effectiveGroups,
    );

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

  const issuerSpaceRole = await getPermission(
    platform,
    spaceId,
    ResourceType.SPACE,
    spaceId,
    principalOf(issuer),
    issuer.groups,
  );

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

export async function getResourceScopedGrantees(
  platform: Platform,
  spaceId: string,
): Promise<{ userIds: Set<string>; groupIds: Set<string> }> {
  const grantees = await invoke(spaceId, "acl.getResourceScopedGrantees");

  return {
    userIds: new Set(grantees.userIds),
    groupIds: new Set(grantees.groupIds),
  };
}

/** The ids a listing may show this viewer; undefined when it needs no filter. */
export async function readableDocumentIds(
  s: SpaceStore,
  viewer: AclViewer | null,
  minPermission: Permission = Permission.VIEWER,
): Promise<string[] | undefined> {
  if (!needsDocumentFilter(viewer)) return undefined;

  const ids =
    viewer.documentScope ??
    (await listAccessibleResources(
      s.platform,
      s.spaceId,
      {
        userId: viewer.userId,
        groups: viewer.userGroups ?? [],
        isInstanceAdmin: false,
      },
      ResourceType.DOCUMENT,
    ));
  if (ids === null) return undefined;

  const readable = await filterReadableResources(
    s.platform,
    s.spaceId,
    ResourceType.DOCUMENT,
    ids,
    viewer,
    minPermission,
  );
  return [...readable];
}
