import type { IdpGroupSync } from "#acl/idpSync.ts";
import type { Auth } from "#auth";
import { config } from "#config";
import { federationOf, syncPeerClients } from "#peerFederation";
import type { Platform } from "#platform/platform.ts";
import { type Database, getAuthDb } from "./connection.ts";
import { prepareAuthDb } from "./init.ts";

/** Process-wide state shared by every module instance. Space data lives in the core. */
export interface PlatformState {
  authDb: Database | null;
  auth: Auth | null;
  idpSync: IdpGroupSync | null;
  initialization: Promise<void> | null;
}

export function createPlatformState(): PlatformState {
  return {
    authDb: null,
    auth: null,
    idpSync: null,
    initialization: null,
  };
}

export function initializeDatabases(platform: Platform): Promise<void> {
  platform.state.initialization ??= (async () => {
    await prepareAuthDb(getAuthDb(platform));
    await syncPeerClients(getAuthDb(platform), federationOf(config()));
    await platform.spaceDatabase.reconcile();
  })();
  return platform.state.initialization;
}

export { getAuthDb };
