import {
  authenticateJobTokenOrSpaceRole,
  verifyFeatureAccess,
  verifyTokenFeature,
} from "#acl/guards.ts";
import { Feature, Permission } from "#acl/permissions.ts";
import { notFoundResponse, requireParam, withApiErrorHandling } from "#api/http.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";
import { invoke } from "#core/client.ts";
import { getExtensionPackage } from "#extensions/store.ts";

/**
 * Download the installed extension package
 *
 * GET /api/v1/spaces/:spaceId/extensions/:extensionId/package
 * Download the raw extension ZIP. Useful for debugging broken packages.
 * Members need to manage extensions; a job needs an editor, so an agent can read an app before
 * changing it.
 *
 * @tag Extensions
 * @jobToken
 * @query draft "true" for the draft waiting for review instead of the installed package.
 * @media application/zip
 */
export const GET: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const spaceId = requireParam(context.var.params, "spaceId");
    const extensionId = requireParam(context.var.params, "extensionId");

    const auth = await authenticateJobTokenOrSpaceRole(
      context.var.services,
      context.var.credentials,
      spaceId,
      Permission.EDITOR,
    );
    if (auth.type === "user") {
      await verifyFeatureAccess(
        context.var.services,
        spaceId,
        Feature.MANAGE_EXTENSIONS,
        auth.user.id,
      );
    } else if (auth.type === "token") {
      await verifyTokenFeature(
        context.var.services,
        auth.token,
        spaceId,
        Feature.MANAGE_EXTENSIONS,
      );
    }

    const draft = new URL(context.req.url).searchParams.get("draft") === "true";
    const pkg = draft
      ? await invoke(spaceId, "extensions.draftPackage", { id: extensionId })
      : await getExtensionPackage(spaceId, extensionId);
    if (!pkg) {
      return notFoundResponse("Extension");
    }

    return new Response(pkg as unknown as BodyInit, {
      headers: {
        "Content-Type": "application/zip",
        "Content-Disposition": `attachment; filename="${extensionId}.zip"`,
      },
    });
  }, "Failed to download extension package");
