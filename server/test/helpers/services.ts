import { initializeDatabases } from "#db/client/db.ts";
import { createBunServices } from "#services/bun/index.ts";

export const services = createBunServices();

await initializeDatabases(services);
