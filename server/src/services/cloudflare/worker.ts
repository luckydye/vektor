import { purgeExpiredSpaces } from "#spaces/spaces.ts";
import { withSpaceInPath } from "#utils/spaceAddress.ts";
import { fetchFromSpace, services } from "./app.ts";
import { openCore, type RunningCore, withCore } from "./core.ts";

export { JobObject } from "./jobObject.ts";
export { SpaceObject } from "./spaceObject.ts";

const core: RunningCore = {
  spaceId: null,
  platform: openCore(undefined, () => core),
  holdsSpace: () => false,
  wakeAt: () => {
    throw new Error("A Worker holds no space to wake");
  },
  tick: () => {},
};

let identityReady = false;

/** Stores what sign-in takes from the settings. The tables come from `migrations/`. */
async function prepareIdentity(): Promise<void> {
  if (identityReady) return;
  await services.identity.prepare();
  identityReady = true;
}

// biome-ignore lint/style/noDefaultExport: the runtime takes the Worker from the default export
export default {
  fetch: (request: Request): Promise<Response> =>
    withCore(core, async () => {
      await prepareIdentity();
      const url = new URL(request.url);
      const target = withSpaceInPath(url);
      return fetchFromSpace(target === url ? request : new Request(target, request));
    }),

  /** Runs on the cron trigger. */
  scheduled: (): Promise<void> =>
    withCore(core, async () => {
      await purgeExpiredSpaces(services);
    }),
};
