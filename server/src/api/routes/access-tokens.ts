import { isPermission, ResourceType } from "#acl/permissions.ts";
import {
  badRequestResponse,
  createdResponse,
  forbiddenResponse,
  jsonResponse,
  notFoundResponse,
  parseJsonBody,
  requireUser,
  withApiErrorHandling,
} from "#api/http.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";

import {
  createAccessToken,
  listPersonalAccessTokens,
  listTokenResources,
  MAX_ACCESS_TOKEN_EXPIRY_DAYS,
} from "#db/space/accessTokens.ts";
import { getSpace, getUserSpaceRole } from "#db/space/spaces.ts";
import { s3CredentialsForToken, s3EndpointForRequest } from "#s3/credentials.ts";
import { addPositiveDays, isValidPositiveDayDuration } from "#utils/datetime.ts";

export const GET: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const user = requireUser(context);
    return jsonResponse({
      tokens: await listPersonalAccessTokens(context.var.platform, user.id),
    });
  }, "Failed to list access tokens");

export const POST: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const user = requireUser(context);
    const body = await parseJsonBody(context.req.raw);
    const { name, spaceId, expiresInDays } = body;

    if (!name || typeof name !== "string" || name.trim().length === 0) {
      throw badRequestResponse("Token name is required");
    }

    if (!spaceId || typeof spaceId !== "string") {
      throw badRequestResponse("Space ID is required");
    }

    const space = await getSpace(context.var.platform, spaceId);
    if (!space) {
      throw notFoundResponse("Space");
    }

    const permission = await getUserSpaceRole(context.var.platform, space, user.id);
    if (!isPermission(permission)) {
      throw forbiddenResponse("You do not hold a role on this space");
    }

    let expiresAt: Date | undefined;
    if (expiresInDays !== undefined && expiresInDays !== null) {
      if (!isValidPositiveDayDuration(expiresInDays, MAX_ACCESS_TOKEN_EXPIRY_DAYS)) {
        throw badRequestResponse(
          `expiresInDays must be greater than 0 and at most ${MAX_ACCESS_TOKEN_EXPIRY_DAYS}`,
        );
      }
      expiresAt = addPositiveDays(new Date(), expiresInDays);
    }

    const store = { platform: context.var.platform, spaceId };
    const result = await createAccessToken(store, {
      name: name.trim(),
      resourceType: ResourceType.SPACE,
      resourceId: spaceId,
      permission,
      expiresAt,
      createdBy: user.id,
    });

    const s3 = s3CredentialsForToken(
      space.slug,
      result.id,
      s3EndpointForRequest(context.req.raw),
    );

    return createdResponse({
      id: result.id,
      token: result.token,
      spaceId,
      permission,
      resources: await listTokenResources(store, result.id),
      ...(s3 ? { s3 } : {}),
      message:
        "Token created successfully. Make sure to save it - you won't be able to see it again!",
    });
  }, "Failed to create access token");
