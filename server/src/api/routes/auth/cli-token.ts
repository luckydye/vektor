import { createAccessToken } from "#acl/accessTokens.ts";
import { isPermission, ResourceType } from "#acl/permissions.ts";
import { getUserSpaceRole } from "#acl/spaceAccess.ts";
import {
  badRequestResponse,
  forbiddenResponse,
  parseJsonBody,
  withApiErrorHandling,
} from "#api/http.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";
import { takeCliLogin } from "#db/cliLogins.ts";
import { getSpace } from "#spaces/spaces.ts";

const CLI_TOKEN_TTL_DAYS = 30;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Exchange a paired CLI code for an access token
 *
 * @tag Auth
 * @public
 */
export const POST: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const body = await parseJsonBody(context.req.raw);
    const { code } = body;

    if (!code || typeof code !== "string") {
      throw badRequestResponse("code is required");
    }

    const login = await takeCliLogin(context.var.services.authDb, code);
    if (!login?.spaceId) {
      throw badRequestResponse("Invalid or expired code");
    }
    const { userId, spaceId } = login;

    const space = await getSpace(context.var.services, spaceId);
    if (!space) {
      throw badRequestResponse("Selected space is no longer available");
    }

    const permission = await getUserSpaceRole(
      context.var.services.identity,
      space,
      userId,
    );
    if (!isPermission(permission)) {
      throw forbiddenResponse("You do not hold a role on this space");
    }

    const expiresAt = new Date(Date.now() + CLI_TOKEN_TTL_DAYS * DAY_MS);

    const result = await createAccessToken(spaceId, {
      name: `CLI (${new Date().toISOString().slice(0, 10)})`,
      resourceType: ResourceType.SPACE,
      resourceId: spaceId,
      permission,
      createdBy: userId,
      expiresAt,
    });

    return Response.json({
      token: result.token,
      spaceId,
      permission,
      expiresAt: expiresAt.toISOString(),
    });
  }, "Token exchange failed");
