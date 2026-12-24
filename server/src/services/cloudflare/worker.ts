import { env } from "cloudflare:workers";
import { isApiPath } from "#api/server/router.ts";
import { initializeDatabases } from "#db/client/db.ts";
import { getIndexedSpaceBySlug } from "#db/spaceIndex.ts";
import { purgeExpiredSpaces } from "#spaces/spaces.ts";
import { isReservedSpaceSlug } from "#utils/slug.ts";
import { answer, services } from "./app.ts";
import { openCore, type RunningCore, withCore } from "./core.ts";

export { SpaceObject } from "./spaceObject.ts";

const SPACE_ROUTE = "/api/v1/spaces/";

const core: RunningCore = {
  spaceId: null,
  platform: openCore(undefined, () => core),
  holdsSpace: () => false,
  wakeAt: () => {
    throw new Error("A Worker holds no space to wake");
  },
};

let databaseReady = false;

/** What a request calls its space: an ID, a slug, or nothing. */
function spaceNameIn(request: Request): string | null {
  const { pathname, searchParams } = new URL(request.url);
  if (request.headers.get("Upgrade") === "websocket") return pathname.split("/")[2];
  if (pathname.startsWith(SPACE_ROUTE)) {
    return pathname.slice(SPACE_ROUTE.length).split("/")[0];
  }
  if (isApiPath(pathname)) {
    return request.headers.get("X-Space-Id") ?? searchParams.get("space");
  }
  const slug = pathname.split("/")[1];
  return isReservedSpaceSlug(slug) ? null : slug;
}

async function spaceOf(request: Request): Promise<string | null> {
  const name = spaceNameIn(request);
  if (!name) return null;
  if (name.startsWith("space_")) return name;
  return (await getIndexedSpaceBySlug(services.authDb, name))?.spaceId ?? null;
}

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
      const spaceId = await spaceOf(request);
      return spaceId ? env.SPACES.getByName(spaceId).fetch(request) : answer(request);
    }),

  /** Runs on the cron trigger. */
  scheduled: (): Promise<void> =>
    withCore(core, async () => {
      await prepareDatabase();
      await purgeExpiredSpaces(services);
    }),
};
