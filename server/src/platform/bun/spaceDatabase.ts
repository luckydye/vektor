import { existsSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import path from "node:path";
import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { isInMemoryDb } from "#config";
import { corePlatform } from "#core/client.ts";
import {
  type ActiveSpaceIndexRecord,
  forgetSpaceDatabase,
  getAssignedSpaceDatabase,
  getIndexedSpace,
  getSpaceDatabaseRecord,
  type IndexedSpaceMetadata,
  markSpaceDeleted,
  resolveLocalSpaceSlugCollision,
  type SpaceIndexRecord,
  upsertSpaceIndex,
} from "#db/auth/spaceIndex.ts";
import { getAuthDb } from "#db/client/connection.ts";
import { many, one } from "#db/client/query.ts";
import { spaceIndex } from "#db/schema/auth.ts";
import { decryptSecret, encryptSecret } from "#db/secretsCrypto.ts";
import { appLogger } from "#observability/logger.ts";
import type { Platform, SpaceDatabase } from "#platform/platform.ts";
import {
  authTokenFromDatabaseUrl,
  closeDatabase,
  createDatabase,
  type DatabaseCredentials,
  dataDirectory,
  getAuthDatabaseUrl,
  getLocalSpaceDatabaseUrl,
  getLocalSpacesDirectory,
  isLocalDatabaseMode,
  resolveSpaceLocation,
  withoutDatabaseCredentials,
} from "./database.ts";

function databaseRecordId(): string {
  return `database_${crypto.randomUUID()}`;
}

function canonicalRemoteDatabaseEndpoint(databaseUrl: string): string {
  const parsed = new URL(withoutDatabaseCredentials(databaseUrl));
  const secure =
    parsed.protocol === "libsql:"
      ? parsed.searchParams.get("tls") !== "0"
      : parsed.protocol === "https:" || parsed.protocol === "wss:";
  const protocol = secure ? "https:" : "http:";

  return new URL(`${protocol}//${parsed.host}${parsed.pathname}`).toString();
}

function sanitizeRemoteSpaceDatabaseUrl(databaseUrl: string): string {
  if (isLocalDatabaseMode()) {
    throw new Error("Hosted database registration requires a remote VEKTOR_DATABASE_URL");
  }

  const sanitizedUrl = withoutDatabaseCredentials(databaseUrl.trim());
  if (
    !sanitizedUrl ||
    !["libsql:", "https:", "http:", "wss:", "ws:"].includes(
      new URL(sanitizedUrl).protocol,
    )
  ) {
    throw new Error("A remote libSQL database URL is required");
  }
  if (
    canonicalRemoteDatabaseEndpoint(sanitizedUrl) ===
    canonicalRemoteDatabaseEndpoint(getAuthDatabaseUrl())
  ) {
    throw new Error("The auth database cannot be registered as a space database");
  }
  return sanitizedUrl;
}

type EncryptedSpaceDatabaseToken = Pick<
  SpaceIndexRecord,
  "authTokenCiphertext" | "authTokenIv" | "authTokenAuthTag"
>;

export function encryptSpaceDatabaseToken(token: string): EncryptedSpaceDatabaseToken {
  const encrypted = encryptSecret(token);
  return {
    authTokenCiphertext: encrypted.ciphertext,
    authTokenIv: encrypted.iv,
    authTokenAuthTag: encrypted.authTag,
  };
}

function decryptSpaceDatabaseToken(row: EncryptedSpaceDatabaseToken): string | undefined {
  if (!row.authTokenCiphertext || !row.authTokenIv || !row.authTokenAuthTag) {
    return undefined;
  }
  return decryptSecret({
    ciphertext: row.authTokenCiphertext,
    iv: row.authTokenIv,
    authTag: row.authTokenAuthTag,
  });
}

export function spaceDatabaseCredentials(
  record: Pick<
    SpaceIndexRecord,
    "id" | "location" | "authTokenCiphertext" | "authTokenIv" | "authTokenAuthTag"
  >,
): DatabaseCredentials {
  if (resolveSpaceLocation(record.location).url.startsWith("file:")) return {};

  const authToken = decryptSpaceDatabaseToken(record);
  if (!authToken) {
    throw new Error(
      `Space database ${record.id} has no token; set one with \`vektor space token ${record.id} <token>\``,
    );
  }
  return { authToken };
}

async function inspectSpaceDatabase(
  platform: Platform,
  location: string,
  credentials: DatabaseCredentials,
): Promise<IndexedSpaceMetadata | null> {
  const resolved = resolveSpaceLocation(location);
  const target = resolved.filePath
    ? { kind: "file", path: resolved.filePath }
    : resolved.url.startsWith("file::memory:")
      ? { kind: "memory" }
      : { kind: "remote", url: resolved.url, authToken: credentials.authToken ?? "" };
  const core = await corePlatform();
  const inspected = JSON.parse(await core.inspectSpace(JSON.stringify(target))) as {
    status: "empty" | "space" | "foreign";
    space?: {
      id: string;
      name: string;
      slug: string;
      createdBy: string;
      createdAt: number;
      updatedAt: number;
    };
  };
  if (inspected.status === "empty") return null;
  if (inspected.status === "foreign" || !inspected.space) {
    throw new Error(
      "The database is not empty and does not contain space metadata; recreate it before enabling",
    );
  }
  const space = inspected.space;
  return {
    id: space.id,
    name: space.name,
    slug: space.slug,
    createdBy: space.createdBy,
    createdAt: new Date(space.createdAt * 1000),
    updatedAt: new Date(space.updatedAt * 1000),
  };
}

function registrationAuthToken(
  databaseUrl: string,
  authToken: string | undefined,
): string {
  const token = authToken?.trim() || authTokenFromDatabaseUrl(databaseUrl.trim());
  if (!token) {
    throw new Error(
      "A hosted space database requires its own token; pass --token or include ?authToken= in the URL",
    );
  }
  return token;
}

export async function registerAvailableSpaceDatabase(
  platform: Platform,
  databaseUrl: string,
  authToken?: string,
): Promise<SpaceIndexRecord> {
  const sanitizedUrl = sanitizeRemoteSpaceDatabaseUrl(databaseUrl);
  const token = registrationAuthToken(databaseUrl, authToken);
  const metadata = await inspectSpaceDatabase(platform, sanitizedUrl, {
    authToken: token,
  });
  if (metadata) {
    throw new Error(
      "The database already contains a space; use `vektor space attach <url>` instead",
    );
  }

  const authDb = getAuthDb(platform);
  const existing = await one(
    authDb.select().from(spaceIndex).where(eq(spaceIndex.location, sanitizedUrl)),
  );
  if (existing) {
    if (existing.status !== "available") {
      throw new Error(`Database is already registered with status "${existing.status}"`);
    }
    return (
      (await one(
        authDb
          .update(spaceIndex)
          .set({ ...encryptSpaceDatabaseToken(token), updatedAt: new Date() })
          .where(eq(spaceIndex.id, existing.id))
          .returning(),
      )) ?? existing
    );
  }

  const now = new Date();
  const registered = await one(
    authDb
      .insert(spaceIndex)
      .values({
        id: databaseRecordId(),
        location: sanitizedUrl,
        status: "available",
        ...encryptSpaceDatabaseToken(token),
        createdAt: now,
        updatedAt: now,
      })
      .returning(),
  );
  if (!registered) {
    throw new Error("Failed to register space database");
  }
  return registered;
}

export async function attachExistingSpaceDatabase(
  platform: Platform,
  databaseUrl: string,
  authToken?: string,
): Promise<ActiveSpaceIndexRecord> {
  const sanitizedUrl = sanitizeRemoteSpaceDatabaseUrl(databaseUrl);
  const token = registrationAuthToken(databaseUrl, authToken);
  const metadata = await inspectSpaceDatabase(platform, sanitizedUrl, {
    authToken: token,
  });
  if (!metadata) {
    throw new Error("The database does not contain space metadata");
  }

  const authDb = getAuthDb(platform);
  const [byUrl, bySpace] = await Promise.all([
    one(authDb.select().from(spaceIndex).where(eq(spaceIndex.location, sanitizedUrl))),
    one(authDb.select().from(spaceIndex).where(eq(spaceIndex.spaceId, metadata.id))),
  ]);
  if (byUrl && bySpace && byUrl.id !== bySpace.id) {
    throw new Error("The database URL and space ID are already registered separately");
  }

  const existing = byUrl ?? bySpace;
  const recordId = existing?.id ?? databaseRecordId();
  const tokenColumns = encryptSpaceDatabaseToken(token);
  if (existing) {
    await authDb
      .update(spaceIndex)
      .set({
        location: sanitizedUrl,
        status: "claimed",
        spaceId: metadata.id,
        ...tokenColumns,
        updatedAt: new Date(),
      })
      .where(eq(spaceIndex.id, existing.id));
  } else {
    const now = new Date();
    await authDb.insert(spaceIndex).values({
      id: recordId,
      location: sanitizedUrl,
      status: "claimed",
      spaceId: metadata.id,
      ...tokenColumns,
      createdAt: now,
      updatedAt: now,
    });
  }

  await upsertSpaceIndex(platform, metadata, recordId, metadata.id);
  return (await getIndexedSpace(platform, metadata.id))!;
}

export async function enableSpaceDatabase(
  platform: Platform,
  recordId: string,
): Promise<SpaceIndexRecord> {
  const authDb = getAuthDb(platform);
  const existing = await one(
    authDb.select().from(spaceIndex).where(eq(spaceIndex.id, recordId)),
  );
  if (!existing) throw new Error(`Database record not found: ${recordId}`);
  if (existing.status !== "claimed" && existing.status !== "disabled") {
    throw new Error(
      `Only claimed or disabled database records can be enabled; current status is "${existing.status}"`,
    );
  }

  const metadata = await inspectSpaceDatabase(
    platform,
    existing.location,
    spaceDatabaseCredentials(existing),
  );
  if (metadata) {
    if (existing.spaceId !== metadata.id) {
      throw new Error(
        `Database metadata does not match the claimed space: expected ${existing.spaceId ?? "an assigned space ID"}, found ${metadata.id}`,
      );
    }

    const indexedForSpace = await one(
      authDb
        .select({ id: spaceIndex.id })
        .from(spaceIndex)
        .where(eq(spaceIndex.spaceId, metadata.id)),
    );
    if (indexedForSpace && indexedForSpace.id !== existing.id) {
      throw new Error(`Space is already assigned to another database: ${metadata.id}`);
    }

    if (existing.status === "disabled") {
      const reclaimed = await one(
        authDb
          .update(spaceIndex)
          .set({ status: "claimed", updatedAt: new Date() })
          .where(
            and(
              eq(spaceIndex.id, existing.id),
              eq(spaceIndex.status, "disabled"),
              eq(spaceIndex.spaceId, metadata.id),
            ),
          )
          .returning({ id: spaceIndex.id }),
      );
      if (!reclaimed) {
        throw new Error(
          `Database record changed while it was being enabled: ${recordId}`,
        );
      }
    }

    const activated = await one(
      authDb
        .update(spaceIndex)
        .set({
          status: "active",
          spaceId: metadata.id,
          name: metadata.name,
          slug: metadata.slug,
          createdBy: metadata.createdBy,
          createdAt: metadata.createdAt,
          updatedAt: metadata.updatedAt,
        })
        .where(
          and(
            eq(spaceIndex.id, existing.id),
            eq(spaceIndex.status, "claimed"),
            eq(spaceIndex.spaceId, metadata.id),
          ),
        )
        .returning(),
    );
    if (!activated) {
      throw new Error(`Database record changed while it was being enabled: ${recordId}`);
    }
    return activated;
  }

  if (existing.status === "claimed") {
    throw new Error(
      `Database claim may still be in use; only an empty disabled database can be enabled: ${recordId}`,
    );
  }

  const enabled = await one(
    authDb
      .update(spaceIndex)
      .set({
        status: "available",
        spaceId: null,
        name: null,
        slug: null,
        createdBy: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(spaceIndex.id, recordId),
          eq(spaceIndex.status, existing.status),
          existing.spaceId
            ? eq(spaceIndex.spaceId, existing.spaceId)
            : isNull(spaceIndex.spaceId),
        ),
      )
      .returning(),
  );
  if (!enabled) {
    throw new Error(`Database record changed while it was being enabled: ${recordId}`);
  }
  return enabled;
}

export async function allocateSpaceDatabase(
  platform: Platform,
  spaceId: string,
): Promise<SpaceIndexRecord> {
  const authDb = getAuthDb(platform);
  const now = new Date();

  if (isInMemoryDb() || isLocalDatabaseMode()) {
    const location = isInMemoryDb()
      ? `memory:${spaceId}`
      : getLocalSpaceDatabaseUrl(spaceId);
    const claimed = await one(
      authDb
        .insert(spaceIndex)
        .values({
          id: databaseRecordId(),
          location,
          status: "claimed",
          spaceId,
          createdAt: now,
          updatedAt: now,
        })
        .returning(),
    );
    if (!claimed) {
      throw new Error(`Failed to allocate a space database for ${spaceId}`);
    }
    return claimed;
  }

  for (;;) {
    const available = await one(
      authDb.select().from(spaceIndex).where(eq(spaceIndex.status, "available")).limit(1),
    );
    if (!available) {
      throw new Error(
        "No hosted space database is available; register one with `vektor space register <url>`",
      );
    }

    const claimed = await one(
      authDb
        .update(spaceIndex)
        .set({ status: "claimed", spaceId, updatedAt: now })
        .where(and(eq(spaceIndex.id, available.id), eq(spaceIndex.status, "available")))
        .returning(),
    );
    if (claimed) return claimed;
  }
}

export async function setSpaceDatabaseAuthToken(
  platform: Platform,
  recordId: string,
  authToken: string,
): Promise<SpaceIndexRecord> {
  const authDb = getAuthDb(platform);
  const existing = await one(
    authDb.select().from(spaceIndex).where(eq(spaceIndex.id, recordId)),
  );
  if (!existing) throw new Error(`Database record not found: ${recordId}`);

  const location = resolveSpaceLocation(existing.location);
  if (location.url.startsWith("file:")) {
    throw new Error("Local space databases do not authenticate with a token");
  }

  const database = createDatabase(location.url, { authToken });
  try {
    await many(database, sql.raw("SELECT 1"));
  } catch (error) {
    throw new Error(
      `The token was rejected by ${withoutDatabaseCredentials(existing.location)}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  } finally {
    closeDatabase(database);
  }

  const updated = await one(
    authDb
      .update(spaceIndex)
      .set({ ...encryptSpaceDatabaseToken(authToken), updatedAt: new Date() })
      .where(eq(spaceIndex.id, recordId))
      .returning(),
  );
  if (!updated) throw new Error(`Failed to store the token for ${recordId}`);
  return updated;
}

export async function wipeSpaceDatabase(record: SpaceIndexRecord): Promise<void> {
  const location = resolveSpaceLocation(record.location);
  const credentials = spaceDatabaseCredentials(record);
  const target = location.filePath
    ? { kind: "file", path: location.filePath }
    : { kind: "remote", url: location.url, authToken: credentials.authToken ?? "" };
  const core = await corePlatform();
  await core.wipeSpace(JSON.stringify(target));
}

export async function recycleSpaceDatabase(
  platform: Platform,
  recordId: string,
): Promise<void> {
  const now = new Date();
  await getAuthDb(platform)
    .update(spaceIndex)
    .set({
      status: "available",
      spaceId: null,
      name: null,
      slug: null,
      createdBy: null,
      deletedAt: null,
      createdAt: now,
      updatedAt: now,
    })
    .where(eq(spaceIndex.id, recordId));
}

async function indexLocalSpace(
  platform: Platform,
  location: string,
  metadata: IndexedSpaceMetadata,
): Promise<void> {
  const authDb = getAuthDb(platform);
  const existing = await one(
    authDb
      .select()
      .from(spaceIndex)
      .where(or(eq(spaceIndex.location, location), eq(spaceIndex.spaceId, metadata.id))),
  );
  const recordId = existing?.id ?? databaseRecordId();
  const values = {
    location,
    status: "active" as const,
    spaceId: metadata.id,
    name: metadata.name,
    slug: metadata.slug,
    createdBy: metadata.createdBy,
    createdAt: metadata.createdAt,
    updatedAt: metadata.updatedAt,
  };
  if (existing) {
    await authDb.update(spaceIndex).set(values).where(eq(spaceIndex.id, existing.id));
  } else {
    await authDb.insert(spaceIndex).values({
      id: recordId,
      ...values,
    });
  }
}

export async function reconcileLocalSpaceIndex(platform: Platform): Promise<void> {
  if (!isLocalDatabaseMode() || isInMemoryDb()) return;

  const spacesDirectory = getLocalSpacesDirectory();
  mkdirSync(spacesDirectory, { recursive: true });
  const discoveredFiles = readdirSync(spacesDirectory)
    .filter((name) => name.endsWith(".db"))
    .map((name) => path.join(spacesDirectory, name));
  const discoveredPaths = new Set(discoveredFiles.map((file) => path.resolve(file)));

  for (const databasePath of discoveredFiles) {
    const location = getLocalSpaceDatabaseUrl(path.basename(databasePath, ".db"));
    let metadata: IndexedSpaceMetadata | null = null;
    try {
      metadata = await inspectSpaceDatabase(platform, location, {});
      if (metadata) {
        metadata = await resolveLocalSpaceSlugCollision(
          getAuthDb(platform),
          metadata,
          async (slug) => {
            const core = await corePlatform();
            const handle = await core.spaceAt(
              metadata!.id,
              JSON.stringify({ kind: "file", path: databasePath }),
            );
            await handle.update(metadata!.name, slug);
            core.closeSpace(metadata!.id);
          },
        );
      }
    } catch {}
    if (!metadata) continue;
    const space = metadata;

    await indexLocalSpace(platform, location, space).catch((error: unknown) =>
      appLogger.error("Failed to index a local space", {
        spaceId: space.id,
        location: withoutDatabaseCredentials(location),
        error,
      }),
    );
  }

  const indexedDatabases = await many(
    getAuthDb(platform)
      .select()
      .from(spaceIndex)
      .where(inArray(spaceIndex.status, ["claimed", "active"])),
  );
  for (const indexed of indexedDatabases) {
    if (!indexed.spaceId) continue;
    const filePath = resolveSpaceLocation(indexed.location).filePath;
    if (!filePath?.startsWith(`${spacesDirectory}${path.sep}`)) continue;
    if (!discoveredPaths.has(path.resolve(filePath))) {
      await markSpaceDeleted(platform, indexed.spaceId);
    }
  }
}

function archivedSpaceDatabasePath(spaceId: string): string {
  return path.join(dataDirectory(), "deleted", "spaces", `${spaceId}.db`);
}

function removeDatabaseFile(filePath: string): void {
  for (const suffix of ["", "-wal", "-shm"]) {
    rmSync(`${filePath}${suffix}`, { force: true });
  }
}

export function createLibsqlSpaceDatabase(platform: () => Platform): SpaceDatabase {
  return {
    reconcile: () => reconcileLocalSpaceIndex(platform()),
    allocate: (spaceId) => allocateSpaceDatabase(platform(), spaceId),

    async coreLocation(spaceId) {
      const record = await getAssignedSpaceDatabase(platform(), spaceId);
      if (!record) return null;
      const location = resolveSpaceLocation(record.location);
      if (location.filePath) {
        return JSON.stringify({ kind: "file", path: location.filePath });
      }
      if (location.url.startsWith("file::memory:")) {
        return JSON.stringify({ kind: "memory" });
      }
      return JSON.stringify({
        kind: "remote",
        url: location.url,
        authToken: decryptSpaceDatabaseToken(record) ?? "",
      });
    },

    async archive(spaceId) {
      const record = await getAssignedSpaceDatabase(platform(), spaceId);
      if (!record) throw new Error(`Space database not found: ${spaceId}`);
      const filePath = resolveSpaceLocation(record.location).filePath;
      if (isInMemoryDb() || !filePath) return true;
      if (!existsSync(filePath)) return false;

      const archivePath = archivedSpaceDatabasePath(spaceId);
      mkdirSync(path.dirname(archivePath), { recursive: true });
      renameSync(filePath, archivePath);
      for (const suffix of ["-wal", "-shm"]) {
        rmSync(`${filePath}${suffix}`, { force: true });
      }
      return true;
    },

    async purge(spaceId) {
      removeDatabaseFile(archivedSpaceDatabasePath(spaceId));

      const record = await getSpaceDatabaseRecord(platform(), spaceId);
      if (!record) return;

      const location = resolveSpaceLocation(record.location);
      if (location.filePath) {
        removeDatabaseFile(location.filePath);
        await forgetSpaceDatabase(platform(), record.id);
      } else if (location.url.startsWith("file::memory:")) {
        await forgetSpaceDatabase(platform(), record.id);
      } else {
        await wipeSpaceDatabase(record);
        await recycleSpaceDatabase(platform(), record.id);
      }
    },
  };
}
