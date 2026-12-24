import { env } from "cloudflare:workers";
import { initializeDatabases } from "#db/client/db.ts";
import { getIndexedSpaceBySlug } from "#db/spaceIndex.ts";
import { answer, services } from "./app.ts";
import { openCore, type RunningCore, withCore } from "./core.ts";

export { SpaceObject } from "./spaceObject.ts";

const SPACE_PATH = /^\/api\/v1\/spaces\/([^/]+)/;

const core: RunningCore = {
  spaceId: null,
  platform: openCore(undefined, () => core),
  holdsSpace: () => false,
  wakeAt: () => {
    throw new Error("A Worker holds no space to wake");
  },
};

let databaseReady = false;

/** The space a request names, by ID or by slug; null when it names none. */
async function spaceOf(request: Request): Promise<string | null> {
  const named =
    SPACE_PATH.exec(new URL(request.url).pathname)?.[1] ??
    request.headers.get("X-Space-Id");
  if (!named) return null;
  const space = decodeURIComponent(named);
  if (space.startsWith("space_")) return space;
  return (await getIndexedSpaceBySlug(services.authDb, space))?.spaceId ?? null;
}

export default {
  fetch: (request: Request): Promise<Response> =>
    withCore(core, async () => {
      if (!databaseReady) {
        await initializeDatabases(services);
        databaseReady = true;
      }
      const spaceId = await spaceOf(request);
      return spaceId ? env.SPACES.getByName(spaceId).fetch(request) : answer(request);
    }),
};
