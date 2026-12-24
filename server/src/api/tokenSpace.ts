import { isPersonalToken } from "#acl/accessTokens.ts";
import { badRequestResponse, notFoundResponse } from "#api/http.ts";
import type { ApiContext } from "#api/server/types.ts";
import { isActiveSpace } from "#db/spaceIndex.ts";

/** For routes whose path names no space. */
export function requireSpaceHeader(context: ApiContext): string {
  const spaceId = context.req.header("X-Space-Id");
  if (!spaceId) throw badRequestResponse("X-Space-Id header is required");
  return spaceId;
}

export function requireSpaceQuery(context: ApiContext): string {
  const spaceId = new URL(context.req.url).searchParams.get("space");
  if (!spaceId) {
    throw badRequestResponse(
      "Add ?space=<spaceId>, naming the space the access token belongs to",
    );
  }
  return spaceId;
}

export async function requirePersonalTokenSpace(
  context: ApiContext,
  userId: string,
  tokenId: string,
): Promise<string> {
  const spaceId = requireSpaceQuery(context);
  if (!(await isActiveSpace(context.var.services.authDb, spaceId))) {
    throw notFoundResponse("Access token");
  }
  if (!(await isPersonalToken(spaceId, userId, tokenId))) {
    throw notFoundResponse("Access token");
  }
  return spaceId;
}
