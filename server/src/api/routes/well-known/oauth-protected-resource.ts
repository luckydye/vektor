import { mcpOAuthOrigin } from "@vektorapp/identity";
import type { ApiRouteHandler } from "#api/server/types.ts";
import { config } from "#config";

/**
 * OAuth protected resource metadata
 *
 * How to authorize against Vektor's MCP endpoint (`/api/mcp`): which
 * authorization server to use and which scopes an access token carries.
 * MCP clients read this after a 401 and send the person to sign in on the
 * website. Served both at the root and at the path of the resource itself.
 *
 * @tag Discovery
 * @public
 */
export const GET: ApiRouteHandler = () => {
  const origin = mcpOAuthOrigin(config().SITE_URL);
  const body = JSON.stringify({
    resource: `${origin}/api/mcp`,
    authorization_servers: [`${origin}/api/auth`],
    jwks_uri: `${origin}/api/auth/jwks`,
    scopes_supported: ["openid", "profile", "email", "offline_access"],
    bearer_methods_supported: ["header"],
    resource_signing_alg_values_supported: ["RS256"],
  });
  return new Response(body, {
    status: 200,
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Cache-Control": "public, max-age=300",
      "Content-Type": "application/json",
    },
  });
};
