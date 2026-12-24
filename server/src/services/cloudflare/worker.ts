import { initializeDatabases } from "#db/client/db.ts";
import { purgeExpiredSpaces } from "#spaces/spaces.ts";
import { fetchFromSpace, services } from "./app.ts";
import { openCore, type RunningCore, withCore } from "./core.ts";

export { SpaceObject } from "./spaceObject.ts";

const core: RunningCore = {
  spaceId: null,
  platform: openCore(undefined, () => core),
  holdsSpace: () => false,
  wakeAt: () => {
    throw new Error("A Worker holds no space to wake");
  },
};

let databaseReady = false;

async function prepareDatabase(): Promise<void> {
  if (databaseReady) return;
  await initializeDatabases(services);
  databaseReady = true;
}

// biome-ignore lint/style/noDefaultExport: the runtime takes the Worker from the default export
export default {
  fetch: (request: Request): Promise<Response> =>
    withCore(core, async () => {
      await prepareDatabase();
      return fetchFromSpace(request);
    }),

  /** Runs on the cron trigger. */
  scheduled: (): Promise<void> =>
    withCore(core, async () => {
      await prepareDatabase();
      await purgeExpiredSpaces(services);
    }),
};
