import type { ApiContext } from "#api/server/types.ts";
import { trustedOrigins } from "#config";
import { getIndexedSpaceBySlug } from "#db/spaceIndex.ts";
import type { Services } from "#services/services.ts";
import { spaceSlugOfHost } from "#utils/spaceAddress.ts";

/** Routes outside any space that its pages need, and that reveal nothing of other spaces' content. */
const INSTANCE_ROUTES = new Set([
  "/.well-known/vektor",
  "/.well-known/jwks.json",
  "/api/v1/access-tokens",
  "/api/v1/access-tokens/[tokenId]",
  "/api/v1/marketplace/extensions",
  "/api/v1/marketplace/extensions/[extensionId]",
  "/api/v1/openapi.json",
  "/api/v1/proxy-media",
  "/api/v1/repository/[token]/[...path]",
  "/api/v1/transcribe",
  "/api/v1/transcribe/on-device",
  "/api/v1/transcribe/on-device/[asset]",
  "/api/v1/url-metadata",
  "/api/v1/users/me",
  "/api/v1/users/me/avatar",
  "/api/v1/users/[userId]/avatar",
  "/api/v1/users/suggestions",
]);

/** Routes that legitimately identify their target space via the `X-Space-Id` header. */
const HEADER_SPACE_ROUTES = new Set([
  "/api/v1/chat/acp",
  "/api/v1/chat/completions",
  "/api/v1/mcp",
]);

const SESSION_PATHS = new Set(["/api/auth/get-session", "/api/auth/sign-out"]);

/** Whether a host may be asked about a space: a space's own host only about that one. */
export async function hostServesSpace(
  { authDb }: Pick<Services, "authDb">,
  host: string,
  space: string,
): Promise<boolean> {
  const slug = spaceSlugOfHost(host);
  if (!slug || slug === space) return true;
  return (await getIndexedSpaceBySlug(authDb, slug))?.spaceId === space;
}

/**
 * Whether the host a request came to answers it. Extensions run in the page of their space with
 * the session of whoever looks at it, so a space's host must not reach into any other space.
 */
export async function hostServesRequest(
  c: ApiContext,
  pattern: string,
): Promise<boolean> {
  const { host, pathname, searchParams } = new URL(c.req.url);
  if (!spaceSlugOfHost(host)) return true;

  if (pattern === "/api/v1/spaces" && c.req.method !== "GET") {
    return false;
  }

  const allMentionedSpaces = [
    c.var.params.spaceId,
    c.var.params.spaceSlug,
    c.req.header("x-space-id"),
    searchParams.get("space"),
    searchParams.get("spaceId"),
  ].filter((space): space is string => !!space);
  for (const space of allMentionedSpaces) {
    if (!(await hostServesSpace(c.var.services, host, space))) return false;
  }

  const boundSpaces = [
    c.var.params.spaceId,
    c.var.params.spaceSlug,
    HEADER_SPACE_ROUTES.has(pattern) ? c.req.header("x-space-id") : undefined,
    pattern === "/api/v1/spaces" ? searchParams.get("space") : undefined,
    pattern === "/api/v1/users" ? searchParams.get("spaceId") : undefined,
  ].filter((space): space is string => !!space);
  if (boundSpaces.length === 0) {
    if (pattern === "/api/v1/users") return searchParams.has("id");
    if (pattern === "/api/v1/spaces") return c.req.method === "GET";
    return INSTANCE_ROUTES.has(pattern) || SESSION_PATHS.has(pathname);
  }
  return true;
}

/** Whether a socket may open: a page of another origin or space must not connect with its visitor's session. */
export async function hostServesSocket(
  services: Pick<Services, "authDb">,
  headers: Headers,
  space: string,
): Promise<boolean> {
  const host = headers.get("host") ?? "";
  const origin = headers.get("origin");
  if (origin !== null) {
    if (!URL.canParse(origin)) return false;
    const from = new URL(origin);
    if (
      from.host !== host &&
      (spaceSlugOfHost(from.host) || !trustedOrigins().includes(from.origin))
    ) {
      return false;
    }
  }
  return hostServesSpace(services, host, space);
}
