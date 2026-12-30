import type { ApiRouteHandler } from "#api/server/types.ts";

/**
 * OAuth authorization server metadata
 *
 * The OAuth 2.0 server Vektor's own sign-in runs, described for MCP clients:
 * the authorization, token and registration endpoints an assistant goes
 * through when a person connects Vektor by signing in on the website.
 * Served both at the root and under the issuer's path, as clients try one or
 * the other.
 *
 * @tag Discovery
 * @public
 * @note Present when the instance signs people in itself; the headless OIDC mode answers 404.
 */
export const GET: ApiRouteHandler = (context) => {
  const { services, requestHeaders, user, session } = context.var;
  const url = new URL(context.req.raw.url);
  url.pathname = "/api/auth/.well-known/oauth-authorization-server";
  return services.identity.handle(
    new Request(url, { method: "GET", headers: requestHeaders }),
    { user, session },
  );
};
