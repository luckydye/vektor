import { countSpaceMembers, resolveGranteeName } from "#acl/directory.ts";
import { canAccess } from "#acl/guards.ts";
import { principalOf, type ResolvedIdentity, resolveIdentity } from "#acl/identity.ts";
import { highestPermission, Permission, ResourceType } from "#acl/permissions.ts";
import { hasAnyResourceScopedAccess, listUserPermissions } from "#acl/store.ts";
import { config } from "#config";
import { createCoreSpace, invoke } from "#core/client.ts";
import {
  deletionTime,
  disableSpaceDatabase,
  getAssignedSpaceDatabase,
  getIndexedSpace,
  getIndexedSpaceBySlug,
  getSpaceDatabaseRecord,
  isActiveSpace,
  listDeletedSpaceDatabases,
  listIndexedSpaces,
  markSpaceDeleted,
  updateIndexedSpaceMetadata,
  upsertSpaceIndex,
} from "#db/auth/spaceIndex.ts";
import { initializeDatabases } from "#db/client/db.ts";
import { openSpaceStore, type SpaceStore } from "#db/client/store.ts";
import { createId } from "#db/ids.ts";
import { getUserPreferences } from "#db/space/userPreferences.ts";
import { appLogger } from "#observability/logger.ts";
import type { Platform } from "#platform/platform.ts";
import { canonicalSpaceSlug, spaceSlugRejection } from "#utils/slug.ts";

const DEFAULT_SPACE_RETENTION_DAYS = 30;

function retentionMs(): number {
  const configured = config().SPACE_RETENTION_DAYS?.trim();
  const days =
    configured && /^\d+$/.test(configured)
      ? Number.parseInt(configured, 10)
      : DEFAULT_SPACE_RETENTION_DAYS;
  return days * 24 * 60 * 60 * 1000;
}

export interface Space {
  id: string;
  name: string;
  slug: string;
  createdBy: string;
  preferences: Record<string, string>;
  createdAt: Date;
  updatedAt: Date;
  userRole?: string;
  memberCount?: number;
  adminAccess?: boolean;
  userPreferences?: Record<string, string>;
}

export class InvalidSpaceSlugError extends Error {}

export class SpaceSlugTakenError extends Error {
  constructor(slug: string) {
    super(`Space with slug "${slug}" already exists`);
  }
}

function isSlugUniqueViolation(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return (
    message.includes("space_index_active_slug_unique") ||
    /UNIQUE constraint failed:\s*space_index\.slug/i.test(message)
  );
}

async function resolveSpaceSlug(
  platform: Platform,
  input: string,
  spaceId?: string,
): Promise<string> {
  const rejection = spaceSlugRejection(input);
  if (rejection) throw new InvalidSpaceSlugError(rejection);

  const slug = canonicalSpaceSlug(input);
  await initializeDatabases(platform);
  const owner = await getIndexedSpaceBySlug(platform, slug);
  if (owner && owner.spaceId !== spaceId) throw new SpaceSlugTakenError(slug);

  return slug;
}

export async function createSpace(
  platform: Platform,
  createdBy: string,
  name: string,
  slug: string,
  preferences?: Record<string, string>,
): Promise<Space> {
  const id = createId("space");
  const now = new Date();

  slug = await resolveSpaceSlug(platform, slug);

  const allocation = await platform.spaceDatabase.allocate(id);

  try {
    const location = await platform.spaceDatabase.coreLocation?.(id);
    if (!location) {
      throw new Error(`Space ${id} has no database location`);
    }

    const targetName = await resolveGranteeName(platform, createdBy);
    const space = await createCoreSpace({
      spaceId: id,
      name,
      slug,
      location,
      actor: { userId: createdBy },
      creatorName: targetName,
      preferences,
    });

    await upsertSpaceIndex(
      platform,
      {
        id,
        name: space.name,
        slug: space.slug,
        createdBy,
        createdAt: now,
        updatedAt: now,
      },
      allocation.id,
      id,
    );

    return {
      id,
      name: space.name,
      slug: space.slug,
      createdBy,
      preferences: space.preferences,
      createdAt: new Date(space.createdAt * 1000),
      updatedAt: new Date(space.updatedAt * 1000),
    };
  } catch (error) {
    await disableSpaceDatabase(platform, allocation.id, id);
    throw isSlugUniqueViolation(error) ? new SpaceSlugTakenError(slug) : error;
  }
}

export async function getSpace(platform: Platform, id: string): Promise<Space | null> {
  await initializeDatabases(platform);
  if (!(await isActiveSpace(platform, id))) return null;
  return await readSpace(await openSpaceStore(platform, id));
}

async function readSpace(store: SpaceStore): Promise<Space | null> {
  const { platform, spaceId: id } = store;
  const row = await invoke<{
    id: string;
    name: string;
    slug: string;
    createdBy: string;
    preferences: Record<string, string>;
    createdAt: number;
    updatedAt: number;
  } | null>(store, "spaces.read");

  if (!row) return null;

  const preferences = { ...row.preferences };
  if (!("brandColor" in preferences)) {
    preferences.brandColor = "#1e293b";
    await invoke(store, "preferences.set", { key: "brandColor", value: "#1e293b" });
  }

  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    createdBy: row.createdBy,
    preferences,
    createdAt: new Date(row.createdAt * 1000),
    updatedAt: new Date(row.updatedAt * 1000),
    memberCount: await countSpaceMembers(platform, id),
  };
}

export async function getSpaceBySlug(
  platform: Platform,
  slug: string,
): Promise<Space | null> {
  await initializeDatabases(platform);
  const indexed =
    (await getIndexedSpaceBySlug(platform, slug)) ??
    (await getIndexedSpace(platform, slug));
  return indexed ? readSpace(await openSpaceStore(platform, indexed.spaceId)) : null;
}

async function readIndexedSpaces(
  platform: Platform,
  read: (store: SpaceStore) => Promise<Space | null>,
): Promise<Space[]> {
  await initializeDatabases(platform);
  const spaces = await Promise.all(
    (await listIndexedSpaces(platform)).map(async ({ spaceId }) =>
      read(await openSpaceStore(platform, spaceId)),
    ),
  );
  return spaces.filter((space): space is Space => space !== null);
}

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
    userPreferences: await getUserPreferences(store, principalOf(identity)),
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
    await openSpaceStore(platform, indexed.spaceId),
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

async function writeIndexedSpaceMetadata(
  platform: Platform,
  spaceId: string,
  values: { name: string; slug: string; updatedAt: Date },
): Promise<void> {
  try {
    await updateIndexedSpaceMetadata(platform, spaceId, values);
  } catch (indexError) {
    throw isSlugUniqueViolation(indexError)
      ? new SpaceSlugTakenError(values.slug)
      : indexError;
  }
}

export async function updateSpace(
  store: SpaceStore,
  name: string,
  slug: string,
  preferences?: Record<string, string>,
): Promise<Space | null> {
  const { spaceId: id } = store;
  const existing = await getSpace(store.platform, id);
  if (!existing) {
    return null;
  }

  if (slug !== existing.slug) {
    slug = await resolveSpaceSlug(store.platform, slug, id);
  }

  const now = new Date();
  await writeIndexedSpaceMetadata(store.platform, id, { name, slug, updatedAt: now });
  let updated: { name: string; slug: string; preferences: Record<string, string> } | null;
  try {
    updated = await invoke<{
      name: string;
      slug: string;
      preferences: Record<string, string>;
    } | null>(store, "spaces.update", { name, slug, preferences });
  } catch (error) {
    await updateIndexedSpaceMetadata(store.platform, id, {
      name: existing.name,
      slug: existing.slug,
      updatedAt: existing.updatedAt,
    });
    throw error;
  }
  if (!updated) {
    await updateIndexedSpaceMetadata(store.platform, id, {
      name: existing.name,
      slug: existing.slug,
      updatedAt: existing.updatedAt,
    });
    return null;
  }

  return {
    id,
    name: updated.name,
    slug: updated.slug,
    createdBy: existing.createdBy,
    preferences: { ...existing.preferences, ...updated.preferences },
    createdAt: existing.createdAt,
    updatedAt: now,
    memberCount: existing.memberCount,
  };
}

export class SpacePurgeFailedError extends Error {
  constructor(spaceId: string, cause: unknown) {
    super(`Space ${spaceId} was deleted, but its data could not be reclaimed`, {
      cause,
    });
    this.name = "SpacePurgeFailedError";
  }
}

export async function deleteSpace(
  platform: Platform,
  id: string,
  options: { purge?: boolean } = {},
): Promise<boolean> {
  await initializeDatabases(platform);
  const databaseRecord = await getAssignedSpaceDatabase(platform, id);
  if (!databaseRecord) return false;

  const databaseExisted = await platform.spaceDatabase.archive(id);

  await markSpaceDeleted(platform, id);
  if (options.purge || retentionMs() === 0) {
    try {
      await purgeSpace(platform, id);
    } catch (error) {
      appLogger.error("Failed to purge a space during its delete", {
        spaceId: id,
        error,
      });
      throw new SpacePurgeFailedError(id, error);
    }
  }

  return databaseExisted;
}

export async function purgeSpace(platform: Platform, spaceId: string): Promise<void> {
  await initializeDatabases(platform);
  const record = await getSpaceDatabaseRecord(platform, spaceId);
  if (record && record.status !== "deleted") {
    throw new Error(`Space ${spaceId} is ${record.status}, not deleted; delete it first`);
  }

  await platform.blobStore.deleteAll(spaceId);

  await platform.transformCache.deleteAll(spaceId);

  await platform.spaceDatabase.purge(spaceId);
  if (!record) return;

  appLogger.info("Purged a deleted space", { spaceId, record: record.id });
}

export async function purgeExpiredSpaces(
  platform: Platform,
  now: Date = new Date(),
): Promise<string[]> {
  await initializeDatabases(platform);
  const retention = retentionMs();
  const purged: string[] = [];

  for (const record of await listDeletedSpaceDatabases(platform)) {
    if (!record.spaceId) continue;
    if (deletionTime(record).getTime() + retention > now.getTime()) continue;
    try {
      await purgeSpace(platform, record.spaceId);
      purged.push(record.spaceId);
    } catch (error) {
      appLogger.error("Failed to purge a deleted space", {
        spaceId: record.spaceId,
        record: record.id,
        error,
      });
    }
  }

  return purged;
}
