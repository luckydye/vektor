import { isPermission, ResourceType } from "#acl/permissions.ts";
import {
  badRequestResponse,
  forbiddenResponse,
  parseJsonBody,
  withApiErrorHandling,
} from "#api/http.ts";
import { pendingCliCodes } from "#api/routes/auth/cli.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";

import { createAccessToken } from "#db/space/accessTokens.ts";
import { getSpace, getUserSpaceRole } from "#db/space/spaces.ts";
import { s3CredentialsForToken, s3EndpointForRequest } from "#s3/credentials.ts";

const CLI_TOKEN_TTL_DAYS = 30;

const DAY_MS = 24 * 60 * 60 * 1000;

export const POST: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const body = await parseJsonBody(context.req.raw);
    const { code } = body;

    if (!code || typeof code !== "string") {
      throw badRequestResponse("code is required");
    }

    const entry = pendingCliCodes.get(code);
    if (!entry) {
      throw badRequestResponse("Invalid or expired code");
    }
    if (Date.now() > entry.expiresAt) {
      pendingCliCodes.delete(code);
      throw badRequestResponse("Code has expired");
    }

    pendingCliCodes.delete(code);

    const { userId, spaceId } = entry;

    const space = await getSpace(context.var.platform, spaceId);
    if (!space) {
      throw badRequestResponse("Selected space is no longer available");
    }

    const permission = await getUserSpaceRole(context.var.platform, space, userId);
    if (!isPermission(permission)) {
      throw forbiddenResponse("You do not hold a role on this space");
    }

    const expiresAt = new Date(Date.now() + CLI_TOKEN_TTL_DAYS * DAY_MS);

    const result = await createAccessToken(
      { platform: context.var.platform, spaceId },
      {
        name: `CLI (${new Date().toISOString().slice(0, 10)})`,
        resourceType: ResourceType.SPACE,
        resourceId: spaceId,
        permission,
        createdBy: userId,
        expiresAt,
      },
    );

    const s3 = s3CredentialsForToken(
      space.slug,
      result.id,
      s3EndpointForRequest(context.req.raw),
    );

    return Response.json({
      token: result.token,
      spaceId,
      permission,
      expiresAt: expiresAt.toISOString(),
      ...(s3 ? { s3 } : {}),
    });
  }, "Token exchange failed");
