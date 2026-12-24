import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { type Database } from "#db/client/connection.ts";
import { inList, many, one } from "#db/client/query.ts";
import { spaceIndex } from "#db/schema/spaceIndex.ts";
import { appLogger } from "#observability/logger.ts";
import { requestScope } from "#utils/requestScope.ts";

export type SpaceIndexRecord = typeof spaceIndex.$inferSelect;
export type ActiveSpaceIndexRecord = SpaceIndexRecord & {
  spaceId: string;
  name: string;
  slug: string;
  createdBy: string;
};

export type ListedSpaceRecord = ActiveSpaceIndexRecord & {
  preferences: Record<string, string>;
};

export interface IndexedSpaceMetadata {
  id: string;
  name: string;
  slug: string;
  createdBy: string;
  preferences?: Record<string, string>;
  createdAt: Date;
  updatedAt: Date;
}

function asActiveSpace(
  record: SpaceIndexRecord | undefined,
): ActiveSpaceIndexRecord | null {
  if (
    record?.status !== "active" ||
    !record.spaceId ||
    !record.name ||
    !record.slug ||
    !record.createdBy
  ) {
    return null;
  }
  return record as ActiveSpaceIndexRecord;
}

export async function listSpaceDatabaseRecords(
  authDb: Database,
): Promise<SpaceIndexRecord[]> {
  return many(authDb.select().from(spaceIndex));
}

export async function disableSpaceDatabase(
  authDb: Database,
  recordId: string,
  expectedSpaceId: string,
): Promise<void> {
  await authDb
    .update(spaceIndex)
    .set({ status: "disabled", updatedAt: new Date() })
    .where(
      and(
        eq(spaceIndex.id, recordId),
        eq(spaceIndex.status, "claimed"),
        eq(spaceIndex.spaceId, expectedSpaceId),
      ),
    );
}

export async function getAssignedSpaceDatabase(
  authDb: Database,
  spaceId: string,
): Promise<SpaceIndexRecord | null> {
  return (
    (await one(
      authDb
        .select()
        .from(spaceIndex)
        .where(
          and(
            eq(spaceIndex.spaceId, spaceId),
            inArray(spaceIndex.status, ["claimed", "active"]),
          ),
        ),
    )) ?? null
  );
}

export async function upsertSpaceIndex(
  authDb: Database,
  metadata: IndexedSpaceMetadata,
  recordId: string,
  expectedSpaceId: string,
): Promise<void> {
  if (metadata.id !== expectedSpaceId) {
    throw new Error(
      `Space metadata does not match the database claim: expected ${expectedSpaceId}, found ${metadata.id}`,
    );
  }

  const updated = await one(
    authDb
      .update(spaceIndex)
      .set({
        spaceId: metadata.id,
        name: metadata.name,
        slug: metadata.slug,
        createdBy: metadata.createdBy,
        preferences: metadata.preferences,
        status: "active",
        createdAt: metadata.createdAt,
        updatedAt: metadata.updatedAt,
      })
      .where(
        and(
          eq(spaceIndex.id, recordId),
          eq(spaceIndex.status, "claimed"),
          eq(spaceIndex.spaceId, expectedSpaceId),
        ),
      )
      .returning({ id: spaceIndex.id }),
  );
  if (!updated) {
    throw new Error(
      `Database claim changed while space ${expectedSpaceId} was being activated`,
    );
  }
}

export async function updateIndexedSpaceMetadata(
  authDb: Database,
  spaceId: string,
  values: {
    name?: string;
    slug?: string;
    preferences?: Record<string, string>;
    updatedAt?: Date;
  },
): Promise<void> {
  const updated = await one(
    authDb
      .update(spaceIndex)
      .set(values)
      .where(and(eq(spaceIndex.spaceId, spaceId), eq(spaceIndex.status, "active")))
      .returning({ id: spaceIndex.id }),
  );
  if (!updated) {
    throw new Error(`Active space index record not found: ${spaceId}`);
  }
}

const indexedSpaceKey = (spaceId: string) => `indexedSpace:${spaceId}`;

export function getIndexedSpace(
  authDb: Database,
  spaceId: string,
): Promise<ActiveSpaceIndexRecord | null> {
  const key = indexedSpaceKey(spaceId);
  return requestScope.memoize(key, async () => {
    const record = await one(
      authDb
        .select()
        .from(spaceIndex)
        .where(and(eq(spaceIndex.spaceId, spaceId), eq(spaceIndex.status, "active")))
        .$withCache(),
    );
    const active = asActiveSpace(record);
    if (!active) requestScope.forget(key);
    return active;
  });
}

const activeSpaceKey = (spaceId: string) => `activeSpace:${spaceId}`;

export function isActiveSpace(authDb: Database, spaceId: string): Promise<boolean> {
  const key = activeSpaceKey(spaceId);
  return requestScope.memoize(key, async () => {
    let active = false;
    try {
      active = (await getIndexedSpace(authDb, spaceId)) !== null;
    } finally {
      if (!active) requestScope.forget(key);
    }
    return active;
  });
}

export async function getIndexedSpaceBySlug(
  authDb: Database,
  slug: string,
): Promise<ActiveSpaceIndexRecord | null> {
  const record = await one(
    authDb
      .select()
      .from(spaceIndex)
      .where(and(eq(spaceIndex.slug, slug), eq(spaceIndex.status, "active")))
      .$withCache(),
  );
  return asActiveSpace(record);
}

/** The space a slug belongs to right now; decides whether the slug is free. */
export async function slugOwner(authDb: Database, slug: string): Promise<string | null> {
  const owner = await one(
    authDb
      .select({ spaceId: spaceIndex.spaceId })
      .from(spaceIndex)
      .where(and(eq(spaceIndex.slug, slug), eq(spaceIndex.status, "active"))),
  );
  return owner?.spaceId ?? null;
}

/** The active spaces, or those among `spaceIds`; one still being attached has no preferences yet. */
export async function listIndexedSpaces(
  authDb: Database,
  spaceIds?: string[],
): Promise<ListedSpaceRecord[]> {
  const records = await many(
    authDb
      .select()
      .from(spaceIndex)
      .where(
        and(
          eq(spaceIndex.status, "active"),
          isNotNull(spaceIndex.preferences),
          spaceIds && inList(spaceIndex.spaceId, spaceIds),
        ),
      ),
  );
  return records as ListedSpaceRecord[];
}

export async function countSpacesCreatedBy(
  authDb: Database,
  userId: string,
): Promise<number> {
  const counted = await one(
    authDb
      .select({ spaces: sql<number>`count(*)` })
      .from(spaceIndex)
      .where(
        and(
          eq(spaceIndex.createdBy, userId),
          inArray(spaceIndex.status, ["active", "disabled"]),
        ),
      ),
  );
  return counted?.spaces ?? 0;
}

export async function countActiveSpaces(authDb: Database): Promise<number> {
  const counted = await one(
    authDb
      .select({ spaces: sql<number>`count(*)` })
      .from(spaceIndex)
      .where(eq(spaceIndex.status, "active")),
  );
  return counted?.spaces ?? 0;
}

export async function listActiveSpaceIds(authDb: Database): Promise<string[]> {
  const records = await many(
    authDb.select().from(spaceIndex).where(eq(spaceIndex.status, "active")),
  );
  return records.flatMap((record) => asActiveSpace(record)?.spaceId ?? []);
}

export async function markSpaceDeleted(authDb: Database, spaceId: string): Promise<void> {
  const now = new Date();
  await authDb
    .update(spaceIndex)
    .set({ status: "deleted", deletedAt: now, updatedAt: now })
    .where(eq(spaceIndex.spaceId, spaceId));
  requestScope.forget(activeSpaceKey(spaceId));
}

export async function listDeletedSpaceDatabases(
  authDb: Database,
): Promise<SpaceIndexRecord[]> {
  const records = await many(
    authDb.select().from(spaceIndex).where(eq(spaceIndex.status, "deleted")),
  );
  return records.sort((a, b) => deletionTime(a).getTime() - deletionTime(b).getTime());
}

export function deletionTime(record: SpaceIndexRecord): Date {
  return record.deletedAt ?? record.updatedAt;
}

export async function forgetSpaceDatabase(
  authDb: Database,
  recordId: string,
): Promise<void> {
  await authDb.delete(spaceIndex).where(eq(spaceIndex.id, recordId));
}

export async function getSpaceDatabaseRecord(
  authDb: Database,
  spaceId: string,
): Promise<SpaceIndexRecord | null> {
  return (
    (await one(
      authDb.select().from(spaceIndex).where(eq(spaceIndex.spaceId, spaceId)),
    )) ?? null
  );
}

export async function resolveLocalSpaceSlugCollision(
  authDb: Database,
  metadata: IndexedSpaceMetadata,
  rename: (slug: string) => Promise<void>,
): Promise<IndexedSpaceMetadata> {
  const owner = await slugOwner(authDb, metadata.slug);
  if (!owner || owner === metadata.id) return metadata;

  let counter = 2;
  let slug: string;
  for (;;) {
    slug = `${metadata.slug}-${counter}`;
    const taken = await slugOwner(authDb, slug);
    if (!taken || taken === metadata.id) break;
    counter++;
  }

  const updatedAt = new Date();
  await rename(slug);
  appLogger.warn("Renamed a local space whose slug was already in use", {
    spaceId: metadata.id,
    previousSlug: metadata.slug,
    slug,
  });
  return { ...metadata, slug, updatedAt };
}
