import { createHash } from "node:crypto";
import {
  authenticateJobTokenOrSpaceRole,
  verifyAccess,
  verifyFeatureAccess,
} from "#acl/guards.ts";
import { toIdentity } from "#acl/identity.ts";
import { Feature, Permission, ResourceType } from "#acl/permissions.ts";
import { hasFeature } from "#acl/store.ts";
import {
  badRequestResponse,
  errorResponse,
  jsonResponse,
  notFoundResponse,
  parseJsonBody,
  requireParam,
  requireUser,
  successResponse,
  withApiErrorHandling,
} from "#api/http.ts";
import type { ApiContext, ApiRouteHandler } from "#api/server/types.ts";
import { invoke } from "#core/client.ts";
import { readAppBundle } from "#extensions/app/bundle.ts";
import { serializeExtension } from "#extensions/serialize.ts";

async function authorizeApply(context: ApiContext) {
  const user = requireUser(context);
  const spaceId = requireParam(context.var.params, "spaceId");
  const extensionId = requireParam(context.var.params, "extensionId");
  await verifyFeatureAccess(
    context.var.platform,
    spaceId,
    Feature.MANAGE_EXTENSIONS,
    user.id,
  );
  return { store: { platform: context.var.platform, spaceId }, extensionId, user };
}

/**
 * Read an app draft's code
 *
 * GET /api/v1/spaces/:spaceId/extension-drafts/:extensionId
 * What the client previews, for editors: a preview runs with the access of whoever looks at it and
 * changes nothing. `digest` names exactly this package when applying it, which takes `canApply`.
 *
 * @tag Extensions
 */
export const GET: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const platform = context.var.platform;
    const user = requireUser(context);
    const spaceId = requireParam(context.var.params, "spaceId");
    const extensionId = requireParam(context.var.params, "extensionId");
    await verifyAccess(
      platform,
      spaceId,
      { type: ResourceType.SPACE, id: spaceId },
      user.id,
      Permission.EDITOR,
    );

    const draft = await invoke({ platform, spaceId }, "extensions.draftPackage", {
      id: extensionId,
    });
    const bundle = draft && readAppBundle(draft);
    if (!bundle) return notFoundResponse("Draft");
    const canApply = await hasFeature(
      platform,
      spaceId,
      Feature.MANAGE_EXTENSIONS,
      await toIdentity(platform, user.id),
    );
    return jsonResponse({ ...bundle, canApply });
  }, "Failed to read extension draft");

/**
 * Apply an app draft
 *
 * POST /api/v1/spaces/:spaceId/extension-drafts/:extensionId
 * Installs the draft for the whole space. `digest` is the one its preview returned; a draft saved
 * since then answers 409.
 *
 * @tag Extensions
 * @body
 */
export const POST: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const { store, extensionId, user } = await authorizeApply(context);
    const { digest } = await parseJsonBody<{ digest?: unknown }>(context.req.raw);
    if (typeof digest !== "string") return badRequestResponse("digest is required");

    const draft = await invoke(store, "extensions.draftPackage", { id: extensionId });
    if (!draft) return notFoundResponse("Draft");
    if (createHash("sha256").update(draft).digest("hex") !== digest) {
      return errorResponse("The draft changed since you previewed it", 409);
    }

    const applied = await invoke(
      store,
      "extensions.applyDraft",
      { id: extensionId, expected: digest },
      { userId: user.id },
    );
    return applied ? jsonResponse(serializeExtension(applied)) : notFoundResponse("Draft");
  }, "Failed to apply extension draft");

/**
 * Discard an app draft
 *
 * DELETE /api/v1/spaces/:spaceId/extension-drafts/:extensionId
 *
 * @tag Extensions
 * @jobToken
 */
export const DELETE: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const spaceId = requireParam(context.var.params, "spaceId");
    const extensionId = requireParam(context.var.params, "extensionId");
    await authenticateJobTokenOrSpaceRole(
      context.var.platform,
      context.var.credentials,
      spaceId,
      Permission.EDITOR,
    );
    const store = { platform: context.var.platform, spaceId };
    const discarded = await invoke(store, "extensions.discardDraft", { id: extensionId });
    return discarded ? successResponse() : notFoundResponse("Draft");
  }, "Failed to discard extension draft");
