import { sql } from "drizzle-orm";
import type { Platform } from "#platform/platform.ts";
import type { Database } from "./connection.ts";
import { spaceMigrations } from "./migrations.ts";
import { runMigrations } from "./migrator.ts";
import { exec } from "./query.ts";

export async function applySpaceDbPragmas(spaceDb: Database) {
  // WAL mode: concurrent reads don't block writes, and writes batch into the
  // WAL file without per-transaction fsyncs (synchronous=NORMAL handles this).
  await exec(spaceDb, sql.raw("PRAGMA journal_mode = WAL"));
  await exec(spaceDb, sql.raw("PRAGMA synchronous = NORMAL"));
  // Keeps the WAL file small; auto-checkpoint at 1000 pages (default).
  await exec(spaceDb, sql.raw("PRAGMA wal_autocheckpoint = 1000"));
}

/** Ready a freshly opened space connection by running the TS migration chain. */
export async function initSpaceDbSchema(
  platform: Platform,
  spaceDb: Database,
  options: { local: boolean; migrations?: boolean },
): Promise<number[]> {
  if (options.local) await applySpaceDbPragmas(spaceDb);
  const applied =
    options.migrations === false
      ? []
      : await runMigrations(platform, spaceDb, spaceMigrations);
  await exec(spaceDb, sql.raw("PRAGMA foreign_keys = ON"));
  return applied;
}
