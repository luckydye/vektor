import type { Database } from "@vektorapp/identity";
import type { Platform } from "#platform/platform.ts";
import { assertOutsideTransaction } from "#utils/transactionScope.ts";

export type { Database };

export function getAuthDb(platform: Platform): Database {
  assertOutsideTransaction("The global database");
  platform.state.authDb ??= platform.globalDatabase.open();
  return platform.state.authDb;
}
