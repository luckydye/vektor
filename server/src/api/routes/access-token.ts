import {
  requireParam,
  requireUser,
  successResponse,
  withApiErrorHandling,
} from "#api/http.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";
import { openPersonalTokenStore } from "#api/tokenSpace.ts";
import { deleteAccessToken, revokeAccessToken } from "#db/space/accessTokens.ts";

export const PATCH: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const user = requireUser(context);
    const tokenId = requireParam(context.var.params, "tokenId");

    const store = await openPersonalTokenStore(context, user.id, tokenId);
    await revokeAccessToken(store, tokenId, user.id);

    return successResponse({ message: "Token revoked successfully" });
  }, "Failed to revoke access token");

export const DELETE: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const user = requireUser(context);
    const tokenId = requireParam(context.var.params, "tokenId");

    const store = await openPersonalTokenStore(context, user.id, tokenId);
    await deleteAccessToken(store, tokenId, user.id);

    return successResponse({ message: "Token deleted successfully" });
  }, "Failed to delete access token");
