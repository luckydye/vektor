import type { Platform } from "#platform/platform.ts";
import { type Database, getAuthDb } from "./connection.ts";
import { prepareAuthDb } from "./init.ts";

export interface PlatformState {
  authDb: Database | null;
  initialization: Promise<void> | null;
}

export function createPlatformState(): PlatformState {
  return { authDb: null, initialization: null };
}

export function initializeDatabases(platform: Platform): Promise<void> {
  platform.state.initialization ??= (async () => {
    await prepareAuthDb(getAuthDb(platform));
    await platform.identity.prepare();
    await platform.spaceDatabase.reconcile();
  })();
  return platform.state.initialization;
}

export { getAuthDb };
