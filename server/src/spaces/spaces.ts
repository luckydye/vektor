import type { Database } from "@vektorapp/identity";
import { countSpaceMembers, resolveGranteeName } from "#acl/directory.ts";
import { Permission } from "#acl/permissions.ts";
import {
  forgetSpaceAccess,
  moveSpaceRoles,
  putSpaceRole,
  syncSpaceGuests,
} from "#acl/spaceRoles.ts";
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
  markSpaceDeleted,
  slugOwner,
  updateIndexedSpaceMetadata,
  upsertSpaceIndex,
} from "#db/spaceIndex.ts";
import { blobs, transformCache } from "#files/blobs.ts";
import { appLogger } from "#observability/logger.ts";
import { forgetSpaceQuotas, resolveNewSpaceQuotas } from "#quota/resolver.ts";
import type { AccessServices, Services } from "#services/services.ts";
import { spaceSlugRejection } from "#utils/reservedNames.ts";
import { canonicalSpaceSlug } from "#utils/slug.ts";

const DEFAULT_SPACE_RETENTION_DAYS = 30;
const DEFAULT_BRAND_COLOR = "#1e293b";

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
  const owner = await slugOwner(authDb, slug);
  if (owner && owner !== spaceId) throw new SpaceSlugTakenError(slug);

  return slug;
}

/** What keeps a new space from having a slug; null for one that is free. */
export async function spaceSlugProblem(
  authDb: Database,
  slug: string,
): Promise<string | null> {
  try {
    await resolveSpaceSlug(authDb, slug);
    return null;
  } catch (error) {
    if (error instanceof InvalidSpaceSlugError || error instanceof SpaceSlugTakenError) {
      return error.message;
    }
    throw error;
  }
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

    // Before the space exists, so that one whose creation broke off still has its owner.
    await putSpaceRole(services.authDb, id, { userId: createdBy }, Permission.OWNER);
    const initialPreferences = { brandColor: DEFAULT_BRAND_COLOR, ...preferences };
    const quotas = await resolveNewSpaceQuotas(services, {
      spaceId: id,
      createdBy,
      preferences: initialPreferences,
    });
    const space = JSON.parse(
      await core.createSpace(
        id,
        name,
        slug,
        location,
        JSON.stringify({ userId: createdBy }),
        JSON.stringify(Object.entries(initialPreferences)),
        JSON.stringify(quotas.limits),
      ),
    ) as {
      name: string;
      slug: string;
      preferences: Record<string, string>;
      createdAt: number;
      updatedAt: number;
    };

    const targetName = await resolveGranteeName(services.identity, createdBy);
    await invoke(
      id,
      "acl.logSpaceRole",
      { userId: createdBy, targetName, permission: Permission.OWNER },
      { userId: createdBy },
    );

    await upsertSpaceIndex(
      services.authDb,
      {
        id,
        name: space.name,
        slug: space.slug,
        createdBy,
        preferences: space.preferences,
        createdAt: now,
        updatedAt: now,
      },
      allocation.id,
      id,
    );
    forgetSpaceQuotas(id);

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
  return await readSpace(services, id);
}

export async function readSpace(
  services: AccessServices,
  spaceId: string,
): Promise<Space | null> {
  const id = spaceId;
  const row = await invoke(spaceId, "spaces.read");

  if (!row) return null;

  const preferences = { ...row.preferences };
  if (!("brandColor" in preferences)) {
    preferences.brandColor = DEFAULT_BRAND_COLOR;
    await invoke(spaceId, "preferences.set", {
      key: "brandColor",
      value: DEFAULT_BRAND_COLOR,
    });
  }

  return {
    ...row,
    preferences,
    memberCount: await countSpaceMembers(services, id),
  };
}

export async function getSpaceBySlug(
  services: AccessServices,
  slug: string,
): Promise<Space | null> {
  const indexed =
    (await getIndexedSpaceBySlug(services.authDb, slug)) ??
    (await getIndexedSpace(services.authDb, slug));
  return indexed ? readSpace(services, indexed.spaceId) : null;
}

/** Copies the space's preferences to where spaces are listed from. */
export async function indexSpacePreferences(
  services: AccessServices,
  spaceId: string,
): Promise<void> {
  const space = await readSpace(services, spaceId);
  if (!space) throw new Error(`Space ${spaceId} has no metadata`);
  await updateIndexedSpaceMetadata(services.authDb, spaceId, {
    preferences: space.preferences,
  });
  forgetSpaceQuotas(spaceId);
}

/** Brings the auth database in line with a space whose own database may come from elsewhere. */
export async function adoptSpace(
  services: AccessServices,
  spaceId: string,
): Promise<void> {
  await moveSpaceRoles(services.authDb, spaceId);
  await syncSpaceGuests(services.authDb, spaceId);
  await indexSpacePreferences(services, spaceId);
}

async function writeIndexedSpaceMetadata(
  authDb: Database,
  spaceId: string,
  values: {
    name: string;
    slug: string;
    preferences: Record<string, string>;
    updatedAt: Date;
  },
): Promise<void> {
  try {
    await updateIndexedSpaceMetadata(authDb, spaceId, values);
    forgetSpaceQuotas(spaceId);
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
  await writeIndexedSpaceMetadata(services.authDb, id, {
    name,
    slug,
    preferences: { ...existing.preferences, ...preferences },
    updatedAt: now,
  });
  let updated: StoredSpace | null;
  try {
    updated = await invoke(spaceId, "spaces.update", { name, slug, preferences });
  } catch (error) {
    await updateIndexedSpaceMetadata(services.authDb, id, {
      name: existing.name,
      slug: existing.slug,
      preferences: existing.preferences,
      updatedAt: existing.updatedAt,
    });
    throw error;
  }
  if (!updated) {
    await updateIndexedSpaceMetadata(services.authDb, id, {
      name: existing.name,
      slug: existing.slug,
      preferences: existing.preferences,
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
  await forgetSpaceAccess(services.authDb, spaceId);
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
