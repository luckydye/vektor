import { verifyAccess } from "#acl/guards.ts";
import { Permission, ResourceType } from "#acl/permissions.ts";
import {
  jsonResponse,
  parseJsonBodyOrEmpty,
  requireParam,
  requireUser,
  withApiErrorHandling,
} from "#api/http.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";
import { startOAuthFlow } from "#integrations/oauthFlow.ts";
import { normalizeRedirectPath } from "#utils/url.ts";

/**
 * Begin connecting an integration
 *
 * Answers with the provider's authorization URL to send the user to.
 *
 * @tag Integrations
 * @body?
 */
export const POST: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const user = requireUser(context);
    const spaceId = requireParam(context.var.params, "spaceId");
    const providerParam = requireParam(context.var.params, "provider");

    await verifyAccess(
      context.var.services,
      spaceId,
      { type: ResourceType.SPACE, id: spaceId },
      user.id,
      Permission.VIEWER,
    );

    const body = await parseJsonBodyOrEmpty<{ redirectTo?: string }>(context.req.raw);
    const redirectTo = normalizeRedirectPath(
      typeof body.redirectTo === "string" ? body.redirectTo : null,
    );

    const authorizeUrl = await startOAuthFlow({
      spaceId,
      provider: providerParam,
      userId: user.id,
      redirectTo,
    });
    return jsonResponse({ authorizeUrl });
  }, "Failed to start integration OAuth flow");
