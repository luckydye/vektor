import { existsSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/libsql";
import { describe, expect, it } from "vitest";
import { corePlatform, invoke } from "#core/client.ts";
import { getAuthDb, initializeDatabases } from "#db/client/db.ts";
import { prepareAuthDb } from "#db/client/init.ts";
import { many, one } from "#db/client/query.ts";
import { spaceIndex } from "#db/schema/spaceIndex.ts";
import { resolveSpaceLocation } from "#platform/bun/database.ts";
import { createSpace } from "#spaces/spaces.ts";
import { platform } from "#test/helpers/platform.ts";

const LEGACY_SPACE_INDEX = `CREATE TABLE space_index (
  "id" TEXT PRIMARY KEY NOT NULL,
  "database_url" TEXT NOT NULL UNIQUE,
  "status" TEXT NOT NULL DEFAULT 'available',
  "space_id" TEXT UNIQUE,
  "name" TEXT,
  "slug" TEXT,
  "created_by" TEXT,
  "created_at" INTEGER NOT NULL,
  "updated_at" INTEGER NOT NULL
)`;

function memoryDb() {
  return drizzle(createClient({ url: "file::memory:" }));
}

async function columnNames(
  db: ReturnType<typeof memoryDb>,
  table: string,
): Promise<string[]> {
  const rows = await many<{ name: string }>(db, sql.raw(`PRAGMA table_info(${table})`));
  return rows.map((row) => String(row.name));
}

describe("space_index.location migration", () => {
  it("creates the column under its current name", async () => {
    const db = memoryDb();
    await prepareAuthDb(db);

    const columns = await columnNames(db, "space_index");
    expect(columns).toContain("location");
    expect(columns).not.toContain("database_url");
  });

  it("renames database_url and keeps the rows", async () => {
    const db = memoryDb();
    await db.run(sql.raw(LEGACY_SPACE_INDEX));
    await db.run(
      sql`INSERT INTO space_index (id, database_url, status, space_id, created_at, updated_at)
          VALUES ('database_1', 'file:./data/spaces/space_1.db', 'active', 'space_1', 1700000000, 1700000000)`,
    );

    await prepareAuthDb(db);

    expect(await columnNames(db, "space_index")).toContain("location");
    const record = await one(db.select().from(spaceIndex));
    expect(record?.location).toBe("file:./data/spaces/space_1.db");
    expect(record?.spaceId).toBe("space_1");
  });

  it("is idempotent across repeated opens", async () => {
    const db = memoryDb();
    await db.run(sql.raw(LEGACY_SPACE_INDEX));
    await prepareAuthDb(db);
    await prepareAuthDb(db);

    const columns = await columnNames(db, "space_index");
    expect(columns.filter((name) => name === "location")).toHaveLength(1);
  });

  it("keeps the unique constraint through the rename", async () => {
    const db = memoryDb();
    await db.run(sql.raw(LEGACY_SPACE_INDEX));
    await prepareAuthDb(db);

    const insert = (id: string) =>
      db.run(
        sql`INSERT INTO space_index (id, location, status, created_at, updated_at)
            VALUES (${id}, 'file:./data/spaces/dup.db', 'available', 1700000000, 1700000000)`,
      );
    await insert("database_1");
    await expect(insert("database_2")).rejects.toThrow();
  });
});

describe("resolveSpaceLocation", () => {
  it("reads a local file location", () => {
    const resolved = resolveSpaceLocation("file:./data/spaces/space_1.db");
    expect(resolved.url).toBe("file:./data/spaces/space_1.db");
    expect(resolved.filePath?.endsWith("/data/spaces/space_1.db")).toBe(true);
    expect(resolved.localFile).toBe(true);
  });

  it("reads an in-memory location as a process-private temporary file", () => {
    const resolved = resolveSpaceLocation("memory:space_1");
    expect(resolved.url.startsWith("file:")).toBe(true);
    expect(resolved.filePath?.endsWith("/space_1.db")).toBe(true);
    expect(resolved.localFile).toBe(true);
  });

  it("passes a remote location through untouched", () => {
    const resolved = resolveSpaceLocation("libsql://space-1.example.com");
    expect(resolved.url).toBe("libsql://space-1.example.com");
    expect(resolved.filePath).toBeNull();
    expect(resolved.localFile).toBe(false);
  });
});

describe("opening a space by its id alone", () => {
  it("finds the database where the space index says it is", async () => {
    await initializeDatabases(platform);
    const space = await createSpace(platform, "mover", "Moved", `moved-${Date.now()}`);
    const directory = mkdtempSync(join(tmpdir(), "vektor-moved-space-"));
    try {
      const core = await corePlatform();
      core.closeSpace(space.id);
      const byId = eq(spaceIndex.spaceId, space.id);
      const record = await one(getAuthDb(platform).select().from(spaceIndex).where(byId));
      const from = resolveSpaceLocation(record!.location).filePath!;
      const to = join(directory, "elsewhere.db");
      for (const suffix of ["", "-wal", "-shm"]) {
        if (existsSync(from + suffix)) renameSync(from + suffix, to + suffix);
      }
      await getAuthDb(platform)
        .update(spaceIndex)
        .set({ location: `file:${to}` })
        .where(byId);

      const grantees = await invoke(space.id, "acl.spaceGrantees");
      expect(JSON.stringify(grantees)).toContain("mover");
      core.closeSpace(space.id);
    } finally {
      await getAuthDb(platform)
        .delete(spaceIndex)
        .where(eq(spaceIndex.spaceId, space.id));
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("refuses a space that has no database", async () => {
    await expect(invoke("space_nowhere", "acl.spaceGrantees")).rejects.toThrow(
      "Space database not found",
    );
  });
});
