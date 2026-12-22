import type { Database, Identity } from "@vektorapp/identity";
import { countSpaceMembers, resolveGranteeName } from "#acl/directory.ts";
import { Permission } from "#acl/permissions.ts";
import { config } from "#config";
import { corePlatform, invoke } from "#core/client.ts";
import type { StoredSpace } from "#core/types.ts";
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
} from "#db/spaceIndex.ts";
import { blobs, transformCache } from "#files/blobs.ts";
import { appLogger } from "#observability/logger.ts";
import type { AccessServices, Services } from "#services/services.ts";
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

export interface Space extends StoredSpace {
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
  authDb: Database,
  input: string,
  spaceId?: string,
): Promise<string> {
  const rejection = spaceSlugRejection(input);
  if (rejection) throw new InvalidSpaceSlugError(rejection);

  const slug = canonicalSpaceSlug(input);
  const owner = await getIndexedSpaceBySlug(authDb, slug);
  if (owner && owner.spaceId !== spaceId) throw new SpaceSlugTakenError(slug);

  return slug;
}

export async function createSpace(
  services: Pick<Services, "authDb" | "identity" | "spaceDatabase">,
  createdBy: string,
  name: string,
  slug: string,
  preferences?: Record<string, string>,
): Promise<Space> {
  const core = await corePlatform();
  const id = core.createSpaceId();
  const now = new Date();

  slug = await resolveSpaceSlug(services.authDb, slug);

  const allocation = await services.spaceDatabase.allocate(id);

  try {
    const location = await services.spaceDatabase.locate(id);
    if (!location) {
      throw new Error(`Space ${id} has no database location`);
    }

    const targetName = await resolveGranteeName(services.identity, createdBy);
    const space = JSON.parse(
      await core.createSpace(
        id,
        name,
        slug,
        location,
        JSON.stringify({ userId: createdBy }),
        JSON.stringify([{ userId: createdBy, targetName, permission: Permission.OWNER }]),
        JSON.stringify(Object.entries(preferences ?? {})),
      ),
    ) as {
      name: string;
      slug: string;
      preferences: Record<string, string>;
      createdAt: number;
      updatedAt: number;
    };

    await upsertSpaceIndex(
      services.authDb,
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
    await disableSpaceDatabase(services.authDb, allocation.id, id);
    throw isSlugUniqueViolation(error) ? new SpaceSlugTakenError(slug) : error;
  }
}

export async function getSpace(
  services: AccessServices,
  id: string,
): Promise<Space | null> {
  if (!(await isActiveSpace(services.authDb, id))) return null;
  return await readSpace(services.identity, id);
}

export async function readSpace(
  identity: Identity,
  spaceId: string,
): Promise<Space | null> {
  const id = spaceId;
  const row = await invoke(spaceId, "spaces.read");

  if (!row) return null;

  const preferences = { ...row.preferences };
  if (!("brandColor" in preferences)) {
    preferences.brandColor = "#1e293b";
    await invoke(spaceId, "preferences.set", { key: "brandColor", value: "#1e293b" });
  }

  return {
    ...row,
    preferences,
    memberCount: await countSpaceMembers(identity, id),
  };
}

export async function getSpaceBySlug(
  services: AccessServices,
  slug: string,
): Promise<Space | null> {
  const indexed =
    (await getIndexedSpaceBySlug(services.authDb, slug)) ??
    (await getIndexedSpace(services.authDb, slug));
  return indexed ? readSpace(services.identity, indexed.spaceId) : null;
}

export async function readIndexedSpaces(
  authDb: Database,
  read: (spaceId: string) => Promise<Space | null>,
): Promise<Space[]> {
  const spaces = await Promise.all(
    (await listIndexedSpaces(authDb)).map(async ({ spaceId }) => read(spaceId)),
  );
  return spaces.filter((space): space is Space => space !== null);
}

async function writeIndexedSpaceMetadata(
  authDb: Database,
  spaceId: string,
  values: { name: string; slug: string; updatedAt: Date },
): Promise<void> {
  try {
    await updateIndexedSpaceMetadata(authDb, spaceId, values);
  } catch (indexError) {
    throw isSlugUniqueViolation(indexError)
      ? new SpaceSlugTakenError(values.slug)
      : indexError;
  }
}

export async function updateSpace(
  services: AccessServices,
  spaceId: string,
  name: string,
  slug: string,
  preferences?: Record<string, string>,
): Promise<Space | null> {
  const id = spaceId;
  const existing = await getSpace(services, id);
  if (!existing) {
    return null;
  }

  if (slug !== existing.slug) {
    slug = await resolveSpaceSlug(services.authDb, slug, id);
  }

  const now = new Date();
  await writeIndexedSpaceMetadata(services.authDb, id, { name, slug, updatedAt: now });
  let updated: StoredSpace | null;
  try {
    updated = await invoke(spaceId, "spaces.update", { name, slug, preferences });
  } catch (error) {
    await updateIndexedSpaceMetadata(services.authDb, id, {
      name: existing.name,
      slug: existing.slug,
      updatedAt: existing.updatedAt,
    });
    throw error;
  }
  if (!updated) {
    await updateIndexedSpaceMetadata(services.authDb, id, {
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
  services: Pick<Services, "authDb" | "spaceDatabase">,
  id: string,
  options: { purge?: boolean } = {},
): Promise<boolean> {
  const databaseRecord = await getAssignedSpaceDatabase(services.authDb, id);
  if (!databaseRecord) return false;

  const databaseExisted = await services.spaceDatabase.archive(id);

  await markSpaceDeleted(services.authDb, id);
  if (options.purge || retentionMs() === 0) {
    try {
      await purgeSpace(services, id);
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

export async function purgeSpace(
  services: Pick<Services, "authDb" | "spaceDatabase">,
  spaceId: string,
): Promise<void> {
  const record = await getSpaceDatabaseRecord(services.authDb, spaceId);
  if (record && record.status !== "deleted") {
    throw new Error(`Space ${spaceId} is ${record.status}, not deleted; delete it first`);
  }

  await blobs.deleteAll(spaceId);

  await transformCache.deleteAll(spaceId);

  await services.spaceDatabase.purge(spaceId);
  if (!record) return;

  appLogger.info("Purged a deleted space", { spaceId, record: record.id });
}

export async function purgeExpiredSpaces(
  services: Pick<Services, "authDb" | "spaceDatabase">,
  now: Date = new Date(),
): Promise<string[]> {
  const retention = retentionMs();
  const purged: string[] = [];

  for (const record of await listDeletedSpaceDatabases(services.authDb)) {
    if (!record.spaceId) continue;
    if (deletionTime(record).getTime() + retention > now.getTime()) continue;
    try {
      await purgeSpace(services, record.spaceId);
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
