import { validateTokenGrant, verifyAccess } from "#acl/guards.ts";
import { resolveIdentity } from "#acl/identity.ts";
import {
  Feature,
  isResourceType,
  meetsPermissionLevel,
  Permission,
  ResourceType,
} from "#acl/permissions.ts";
import { issuerRole } from "#acl/store.ts";
import {
  badRequestResponse,
  createdResponse,
  forbiddenResponse,
  jsonResponse,
  parseJsonBody,
  requireParam,
  requireUser,
  withApiErrorHandling,
} from "#api/http.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";

import {
  createAccessToken,
  listAccessTokens,
  listTokenResources,
  MAX_ACCESS_TOKEN_EXPIRY_DAYS,
} from "#db/space/accessTokens.ts";
import { getSpace } from "#db/space/spaces.ts";
import { s3CredentialsForToken, s3EndpointForRequest } from "#s3/credentials.ts";
import { addPositiveDays, isValidPositiveDayDuration } from "#utils/datetime.ts";

export const GET: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const user = requireUser(context);
    const spaceId = requireParam(context.var.params, "spaceId");

    await verifyAccess(
      context.var.platform,
      spaceId,
      { type: ResourceType.SPACE, id: spaceId },
      user.id,
      Permission.EDITOR,
    );

    const tokens = await listAccessTokens({
      platform: context.var.platform,
      spaceId,
    });

    const tokensWithResources = await Promise.all(
      tokens.map(async (token) => {
        const resources = await listTokenResources(
          { platform: context.var.platform, spaceId },
          token.id,
        );
        return {
          ...token,
          resources,
        };
      }),
    );

    return jsonResponse({ tokens: tokensWithResources });
  }, "Failed to list access tokens");

export const POST: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const user = requireUser(context);
    const spaceId = requireParam(context.var.params, "spaceId");

    await verifyAccess(
      context.var.platform,
      spaceId,
      { type: ResourceType.SPACE, id: spaceId },
      user.id,
      Permission.OWNER,
    );

    const body = await parseJsonBody(context.req.raw);
    const { name, resourceType, resourceId, permission, expiresInDays } = body;

    if (!name || typeof name !== "string" || name.trim().length === 0) {
      throw badRequestResponse("Token name is required");
    }

    if (!permission || typeof permission !== "string") {
      throw badRequestResponse("Permission is required");
    }

    const isExtensionsCapability = permission === "extensions";

    let grant: { resourceType: ResourceType; resourceId: string; permission: Permission };

    if (isExtensionsCapability) {
      grant = {
        resourceType: ResourceType.FEATURE,
        resourceId: Feature.MANAGE_EXTENSIONS,
        permission: Permission.VIEWER,
      };
    } else {
      if (!resourceType || !isResourceType(resourceType)) {
        throw badRequestResponse(
          `Resource type must be one of: ${Object.values(ResourceType).join(", ")}`,
        );
      }

      if (!resourceId || typeof resourceId !== "string") {
        throw badRequestResponse("Resource ID is required");
      }

      grant = {
        resourceType,
        resourceId,
        permission: validateTokenGrant(resourceType, permission),
      };
    }

    const cap = await issuerRole(
      context.var.platform,
      spaceId,
      await resolveIdentity(context.var.platform, user.id),
      grant.resourceType,
      grant.resourceId,
    );
    if (!meetsPermissionLevel(cap, grant.permission)) {
      throw forbiddenResponse(
        cap
          ? `You hold ${cap} here, so a token cannot be granted ${grant.permission}`
          : "You hold no role here of your own; instance admin access cannot be delegated to a token",
      );
    }

    let expiresAt: Date | undefined;
    if (expiresInDays !== undefined) {
      if (!isValidPositiveDayDuration(expiresInDays, MAX_ACCESS_TOKEN_EXPIRY_DAYS)) {
        throw badRequestResponse(
          `expiresInDays must be greater than 0 and at most ${MAX_ACCESS_TOKEN_EXPIRY_DAYS}`,
        );
      }
      expiresAt = addPositiveDays(new Date(), expiresInDays);
    }

    const store = { platform: context.var.platform, spaceId };
    const result = await createAccessToken(store, {
      ...grant,
      name: name.trim(),
      expiresAt,
      createdBy: user.id,
    });

    const resources = await listTokenResources(store, result.id);
    const space = await getSpace(context.var.platform, spaceId);
    const s3 = space
      ? s3CredentialsForToken(
          space.slug,
          result.id,
          s3EndpointForRequest(context.req.raw),
        )
      : undefined;

    return createdResponse({
      id: result.id,
      token: result.token,
      resources,
      ...(s3 ? { s3 } : {}),
      message:
        "Token created successfully. Make sure to save it - you won't be able to see it again!",
    });
  }, "Failed to create access token");
