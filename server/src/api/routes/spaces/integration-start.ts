import { verifyAccess } from "#acl/guards.ts";
import { Permission, ResourceType } from "#acl/permissions.ts";
import { requireParam, withApiErrorHandling } from "#api/http.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";
import { startOAuthFlow } from "#integrations/oauthFlow.ts";

const redirect = (location: string) =>
  new Response(null, { status: 302, headers: { location } });

/**
 * Open the provider's page to connect an integration
 *
 * The link a chat hands out: it asks for a Vektor sign-in first when there is none.
 *
 * @tag Integrations
 */
export const GET: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const spaceId = requireParam(context.var.params, "spaceId");
    const provider = requireParam(context.var.params, "provider");
    const { user, services } = context.var;
    if (!user) {
      const { pathname } = new URL(context.req.raw.url);
      return redirect(`/login?next=${encodeURIComponent(pathname)}`);
    }

    await verifyAccess(
      services,
      spaceId,
      { type: ResourceType.SPACE, id: spaceId },
      user.id,
      Permission.VIEWER,
    );
    return redirect(
      await startOAuthFlow({ spaceId, provider, userId: user.id, redirectTo: null }),
    );
  }, "Failed to start integration OAuth flow");
