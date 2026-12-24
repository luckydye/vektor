import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { account, user } from "@vektorapp/identity/schema";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/libsql";
import { beforeAll, describe, expect, it } from "vitest";
import type { Database } from "#db/client/connection.ts";
import { prepareAuthDb } from "#db/client/init.ts";
import { one } from "#db/client/query.ts";
import { generateCreateTableSQL } from "#db/client/schemaUtils.ts";
import { spaceIndex } from "#db/schema/spaceIndex.ts";
import { resolveLocalSpaceSlugCollision } from "#db/spaceIndex.ts";
import { closeDatabase, createDatabase } from "#services/bun/database.ts";
import { services } from "./helpers/services.ts";

let authDb: ReturnType<typeof createDatabase>;

beforeAll(async () => {
  authDb = createDatabase("file::memory:");
  await prepareAuthDb(authDb);
});

/** Columns by name, since a migration can only add them at the end. */
async function schemaOf(database: Database) {
  return {
    columns: await database.all(
      sql`SELECT m.name AS "table", c.name, c.type, c."notnull", c.dflt_value, c.pk
          FROM sqlite_schema AS m, pragma_table_info(m.name) AS c
          WHERE m.type = 'table' ORDER BY m.name, c.name`,
    ),
    indexes: await database.all(
      sql`SELECT name, sql FROM sqlite_schema WHERE type = 'index' ORDER BY name`,
    ),
  };
}

describe("auth database schema", () => {
  it("round-trips a millisecond timestamp as a usable date", async () => {
    const expiresAt = new Date(Date.now() + 3_600_000);
    const now = new Date();
    await authDb.insert(user).values({
      id: "user-timestamp",
      name: "Timestamp Test User",
      email: "timestamp-test@example.com",
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
    });
    await authDb.insert(account).values({
      id: "account-timestamp",
      accountId: "subject",
      providerId: "sso",
      userId: "user-timestamp",
      accessToken: "token",
      accessTokenExpiresAt: expiresAt,
      createdAt: now,
      updatedAt: now,
    });

    const row = await one(
      authDb.select().from(account).where(eq(account.id, "account-timestamp")),
    );

    expect(row?.accessTokenExpiresAt).toBeInstanceOf(Date);
    expect(row?.accessTokenExpiresAt?.getTime()).toBe(expiresAt.getTime());
  });

  it("declares integer-backed columns as INTEGER", () => {
    expect(generateCreateTableSQL(account)).toContain(
      '"access_token_expires_at" INTEGER',
    );
    expect(generateCreateTableSQL(user)).toContain('"email_verified" INTEGER');
  });

  it("is the same after the Cloudflare migrations", async () => {
    const client = createClient({ url: ":memory:" });
    const directory = join(process.cwd(), "src/services/cloudflare/migrations");
    for (const file of (await readdir(directory)).sort()) {
      await client.executeMultiple(await readFile(join(directory, file), "utf8"));
    }

    expect(await schemaOf(drizzle(client))).toEqual(await schemaOf(authDb));
  });
});

describe("active space slug uniqueness", () => {
  function activeSpaceRow(index: number, slug: string) {
    return {
      id: `database_${index}`,
      location: `memory:space_${index}`,
      status: "active" as const,
      spaceId: `space_${index}`,
      name: `Space ${index}`,
      slug,
      createdBy: "local",
      createdAt: new Date(),
      updatedAt: new Date(),
    };
  }

  it("refuses a second active space on the same slug", async () => {
    const database = createDatabase("file::memory:");
    await prepareAuthDb(database);

    await database.insert(spaceIndex).values(activeSpaceRow(1, "engineering"));
    await expect(
      database.insert(spaceIndex).values(activeSpaceRow(2, "engineering")),
    ).rejects.toThrow();
  });

  it("renames a discovered local space when its slug is already active", async () => {
    const database = createDatabase("file::memory:");
    await prepareAuthDb(database);

    const now = new Date();
    await database.insert(spaceIndex).values([
      activeSpaceRow(1, "demo"),
      activeSpaceRow(2, "demo-2"),
    ]);
    const metadata = {
      id: "space_local_copy",
      name: "Demo copy",
      slug: "demo",
      createdBy: "local",
      createdAt: now,
      updatedAt: now,
    };
    const renamed: string[] = [];

    const resolved = await resolveLocalSpaceSlugCollision(
      database,
      metadata,
      async (slug) => {
        renamed.push(slug);
      },
    );

    expect(resolved.slug).toBe("demo-3");
    expect(renamed).toEqual(["demo-3"]);
    closeDatabase(database);
  });
});
