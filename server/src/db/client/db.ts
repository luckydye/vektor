import type { Platform } from "#platform/platform.ts";
import { prepareAuthDb } from "./init.ts";

/** Has to finish before anything reads the global database. */
export async function initializeDatabases(platform: Platform): Promise<void> {
  await prepareAuthDb(platform.authDb);
  await platform.identity.prepare();
  await platform.spaceDatabase.reconcile();
}
