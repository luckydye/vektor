import type { BaseSQLiteDatabase } from "drizzle-orm/sqlite-core";
import type { Platform } from "#platform/platform.ts";
import { assertOutsideTransaction } from "#utils/transactionScope.ts";

export type Database = BaseSQLiteDatabase<"async" | "sync", unknown>;

export function getAuthDb(platform: Platform): Database {
  assertOutsideTransaction("The global database");
  platform.state.authDb ??= platform.globalDatabase.open();
  return platform.state.authDb;
}
