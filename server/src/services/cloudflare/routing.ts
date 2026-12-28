import { env } from "cloudflare:workers";
import { isApiPath } from "#api/server/router.ts";
import { hostServesSocket } from "#api/spaceHost.ts";
import type { Database } from "#db/client/connection.ts";
import { getIndexedSpaceBySlug } from "#db/spaceIndex.ts";
import { isReservedSpaceSlug } from "#utils/slug.ts";
import { currentCore } from "./core.ts";

const SPACE_ROUTE = "/api/v1/spaces/";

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

async function spaceOf(authDb: Database, request: Request): Promise<string | null> {
  const name = spaceNameIn(request);
  if (!name) return null;
  if (name.startsWith("space_")) return name;
  return (await getIndexedSpaceBySlug(authDb, name))?.spaceId ?? null;
}

/** Sends a request to the object of its space, or answers it here if it is that one or needs none. */
export async function route(
  authDb: Database,
  request: Request,
  answer: (request: Request) => Promise<Response>,
): Promise<Response> {
  const spaceId = await spaceOf(authDb, request);
  if (
    spaceId &&
    request.headers.get("Upgrade") === "websocket" &&
    !(await hostServesSocket({ authDb }, request.headers, spaceId))
  ) {
    return new Response(null, { status: 403 });
  }
  return !spaceId || spaceId === currentCore().spaceId
    ? answer(request)
    : env.SPACES.getByName(spaceId).fetch(request);
}
