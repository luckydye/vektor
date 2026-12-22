import { isPersonalToken } from "#acl/accessTokens.ts";
import { badRequestResponse, notFoundResponse } from "#api/http.ts";
import type { ApiContext } from "#api/server/types.ts";
import { isActiveSpace } from "#db/spaceIndex.ts";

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
  if (!(await isActiveSpace(context.var.platform, spaceId))) {
    throw notFoundResponse("Access token");
  }
  if (!(await isPersonalToken(context.var.platform, spaceId, userId, tokenId))) {
    throw notFoundResponse("Access token");
  }
  return spaceId;
}
