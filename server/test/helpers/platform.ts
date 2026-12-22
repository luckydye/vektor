import { initializeDatabases } from "#db/client/db.ts";
import { createBunPlatform } from "#platform/bun/index.ts";

export const platform = createBunPlatform();

await initializeDatabases(platform);
