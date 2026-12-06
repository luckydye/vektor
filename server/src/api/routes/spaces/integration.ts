import { verifyAccess } from "#acl/guards.ts";
import { Permission, ResourceType } from "#acl/permissions.ts";
import {
  badRequestResponse,
  jsonResponse,
  parseJsonBody,
  requireParam,
  requireUser,
  successResponse,
  withApiErrorHandling,
} from "#api/http.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";
import { invoke } from "#core/client.ts";
import { openSpaceStore } from "#db/client/store.ts";
import {
  deleteOAuthIntegrationForUser,
  getOAuthIntegrationForUser,
} from "#db/space/oauthIntegrations.ts";

import {
  buildIntegrationView,
  getOAuthProviderDefinition,
} from "#integrations/oauthProviders.ts";
import type { Platform } from "#platform/platform.ts";

/**
 * Read one integration's connection state
 *
 * @tag Integrations
 * @param provider Integration provider id, e.g. `github`.
 */
export const GET: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const user = requireUser(context);
    const spaceId = requireParam(context.var.params, "spaceId");
    const providerParam = requireParam(context.var.params, "provider");

    await verifyAccess(
      context.var.platform,
      spaceId,
      { type: ResourceType.SPACE, id: spaceId },
      user.id,
      Permission.VIEWER,
    );

    const definition = await getOAuthProviderDefinition(
      context.var.platform,
      spaceId,
      providerParam,
    );
    if (!definition) {
      throw badRequestResponse("Unsupported integration provider");
    }

    const store = await openSpaceStore(context.var.platform, spaceId);
    const connection = await getOAuthIntegrationForUser(store, user.id, providerParam);

    return jsonResponse({ connection: buildIntegrationView(definition, connection) });
  }, "Failed to get integration status");

/**
 * Pick the model the user's agent chats run on
 *
 * A model runs every agent chat on this integration; null returns them to the
 * instance's provider.
 *
 * @tag Integrations
 * @param provider Integration provider id, e.g. `chatgpt`.
 * @body
 */
export const PATCH: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const user = requireUser(context);
    const spaceId = requireParam(context.var.params, "spaceId");
    const providerParam = requireParam(context.var.params, "provider");

    await verifyAccess(
      context.var.platform,
      spaceId,
      { type: ResourceType.SPACE, id: spaceId },
      user.id,
      Permission.VIEWER,
    );

    const body = await parseJsonBody<{ aiModel?: unknown }>(context.req.raw);
    const aiModel = typeof body.aiModel === "string" ? body.aiModel.trim() : body.aiModel;
    if (aiModel !== null && (typeof aiModel !== "string" || !aiModel)) {
      throw badRequestResponse("aiModel must be a model id or null");
    }

    const definition = await getOAuthProviderDefinition(
      context.var.platform,
      spaceId,
      providerParam,
    );
    if (!definition?.integration.ai) {
      throw badRequestResponse(`${providerParam} does not provide AI models`);
    }

    const store = await openSpaceStore(context.var.platform, spaceId);
    const connection = await getOAuthIntegrationForUser(store, user.id, providerParam);
    if (!connection) {
      throw badRequestResponse(`${providerParam} is not connected for this user`);
    }

    await invoke(store, "oauth.setAiModel", {
      userId: user.id,
      provider: providerParam,
      aiModel,
    });
    const updated = await getOAuthIntegrationForUser(store, user.id, providerParam);
    return jsonResponse({ connection: buildIntegrationView(definition, updated) });
  }, "Failed to update integration");

/**
 * Disconnect an integration
 *
 * @tag Integrations
 * @param provider Integration provider id, e.g. `github`.
 */
export const DELETE: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const user = requireUser(context);
    const spaceId = requireParam(context.var.params, "spaceId");
    const providerParam = requireParam(context.var.params, "provider");

    await verifyAccess(
      context.var.platform,
      spaceId,
      { type: ResourceType.SPACE, id: spaceId },
      user.id,
      Permission.VIEWER,
    );

    // Disconnecting stays available after the extension is uninstalled, so the
    // stored credential can always be revoked.
    const store = await openSpaceStore(context.var.platform, spaceId);
    await deleteOAuthIntegrationForUser(store, user.id, providerParam);
    return successResponse();
  }, "Failed to disconnect integration");
