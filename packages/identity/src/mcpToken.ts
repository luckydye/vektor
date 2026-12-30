import { eq } from "drizzle-orm";
import { signedIn } from "./accounts.ts";
import { user } from "./schema.ts";
import { verifyToken } from "./tokens.ts";
import type { BuiltInConfig, Database, RequestIdentity } from "./types.ts";

const AUTH_BASE_PATH = "/api/auth";
const MCP_PATH = "/api/mcp";

/** The public origin the MCP OAuth URLs are built on. */
export function mcpOAuthOrigin(siteUrl: string | undefined): string {
  return new URL(siteUrl?.trim() || "http://localhost:8080").origin;
}

/** The issuer of the access tokens the MCP endpoint accepts. */
export function mcpOAuthIssuer(siteUrl: string | undefined): string {
  return `${mcpOAuthOrigin(siteUrl)}${AUTH_BASE_PATH}`;
}

/** The audience access tokens for the MCP endpoint carry. */
export function mcpAudience(siteUrl: string | undefined): string {
  return `${mcpOAuthOrigin(siteUrl)}${MCP_PATH}`;
}

/**
 * Signs the caller of an MCP request in through its OAuth access token: the
 * one the browser sign-in ("connect Vektor to your assistant") ends with.
 * Null when the header carries no such token; the caller stays anonymous and
 * falls through to the other credentials.
 */
export async function resolveMcpBearer(
  config: BuiltInConfig,
  db: () => Database,
  headers: Headers,
): Promise<RequestIdentity | null> {
  const authorization = headers.get("authorization");
  if (!authorization?.startsWith("Bearer ")) return null;
  const token = authorization.slice("Bearer ".length);
  // Access tokens (`at_…`) belong to the ACL, not to the sign-in here.
  if (!token || token.startsWith("at_")) return null;

  const issuer = mcpOAuthIssuer(config.SITE_URL);
  const claims = await verifyToken(token, {
    issuer,
    audience: mcpAudience(config.SITE_URL),
    keysUrl: `${issuer}/jwks`,
  });
  if (!claims) return null;

  const userId = claims.sub;
  if (typeof userId !== "string") return null;
  const expiresAt = claims.exp;
  if (typeof expiresAt !== "number") return null;
  const [account] = await db().select().from(user).where(eq(user.id, userId)).limit(1);
  if (!account) return null;
  return {
    ...signedIn(account, {
      id: typeof claims.jti === "string" ? claims.jti : token,
      createdAt: typeof claims.iat === "number" ? claims.iat : expiresAt,
      expiresAt,
    }),
    // The `Authorization` header was the sign-in, so it is no access token.
    bearer: true,
  };
}
