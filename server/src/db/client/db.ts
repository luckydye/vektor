import type { Services } from "#services/services.ts";
import { prepareAuthDb } from "./init.ts";

/** Has to finish before anything reads the global database. */
export async function initializeDatabases(
  services: Pick<Services, "authDb" | "identity" | "spaceDatabase">,
): Promise<void> {
  await prepareAuthDb(services.authDb);
  await services.identity.prepare();
  await services.spaceDatabase.reconcile();
}
