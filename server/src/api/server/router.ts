import type { Next } from "hono";
import { withAttributionScope } from "#acl/attribution.ts";
import { AclFailure } from "#acl/errors.ts";
import { resolveClientIp } from "#api/clientIp.ts";
import { aclFailureResponse, withSetCookie } from "#api/http.ts";
import {
  checkAddressRateLimit,
  checkRateLimit,
  type RateLimitCheck,
} from "#api/rateLimit.ts";
import type { ApiRoute } from "#api/routes.ts";
import { hostServesRequest } from "#api/spaceHost.ts";
import { getPublicEnv, trustedOrigins } from "#config";
import { appLogger } from "#observability/logger.ts";
import { setHttpRoute, UNMATCHED_ROUTE } from "#observability/metrics.ts";
import type { Services } from "#services/services.ts";
import { requestScope } from "#utils/requestScope.ts";
import { type CompiledRoute, compileRoute, matchRoute, sortRoutes } from "./matcher.ts";
import type { ApiContext, ApiRouteMethod, ApiRouteModule } from "./types.ts";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

const allowedOrigins = new Set(
  trustedOrigins().flatMap((value) => {
    try {
      return [new URL(value).origin];
    } catch {
      return [];
    }
  }),
);

function isCrossSiteForgery(c: ApiContext, method: string): boolean {
  if (SAFE_METHODS.has(method)) return false;
  const origin = c.req.header("origin");
  if (!origin) return false;
  if (allowedOrigins.has(origin)) return false;
  try {
    return new URL(origin).host !== c.req.header("host");
  } catch {
    return true;
  }
}

function clientIp(c: ApiContext): string {
  return resolveClientIp(c.env.clientAddress, c.req.header("x-forwarded-for"));
}

async function hydrateRequestContext(c: ApiContext): Promise<string | undefined> {
  const headers = new Headers(c.req.raw.headers);
  const ip = clientIp(c);
  if (ip) {
    headers.set("x-forwarded-for", ip);
  } else {
    headers.delete("x-forwarded-for");
  }

  const { user, session, setCookie, bearer } =
    await c.var.services.identity.resolve(headers);

  c.set("publicEnv", getPublicEnv());
  c.set("requestHeaders", headers);
  c.set("session", session);
  c.set("user", user);
  c.set("credentials", {
    jobToken: headers.get("X-Job-Token"),
    authorization: bearer ? null : headers.get("Authorization"),
    cookie: headers.get("Cookie"),
    user,
  });
  return setCookie;
}

export function isGitPath(pathname: string): boolean {
  const spaceEnd = pathname.indexOf("/", 1);
  return spaceEnd > 1 && pathname.startsWith("/git/", spaceEnd);
}

export function isApiPath(pathname: string): boolean {
  return (
    isGitPath(pathname) ||
    pathname === "/api" ||
    pathname.startsWith("/api/") ||
    pathname === "/.well-known/vektor" ||
    pathname === "/.well-known/jwks.json" ||
    pathname.startsWith("/.well-known/oauth-")
  );
}

function resolveHandler(module: ApiRouteModule, method: string) {
  const handler = module[method as ApiRouteMethod] ?? module.ALL;
  return handler;
}

function jsonError(status: number, message: string): Response {
  return Response.json({ error: message }, { status });
}

function withRateLimitHeaders(response: Response, limit: RateLimitCheck): Response {
  try {
    response.headers.set("X-Limit-Remaining", String(limit.remaining));
  } catch {}
  return response;
}

function logRateLimit(path: string, method: string, limit: RateLimitCheck): void {
  appLogger.warn("API rate limit exceeded", {
    path,
    method,
    key: limit.key,
    blocked: limit.blocked,
  });
}

function rateLimitedResponse(limit: RateLimitCheck): Response {
  return Response.json(
    {
      error: limit.blocked
        ? "API access temporarily disabled for this client"
        : "Too many requests",
    },
    {
      status: 429,
      headers: {
        "Retry-After": String(limit.retryAfterSeconds),
        "X-Limit-Remaining": "0",
      },
    },
  );
}

export function createApiRouter(
  services: Services,
  routes: ApiRoute[],
): (c: ApiContext, next: Next) => Promise<Response | undefined> {
  const compiledRoutes = sortRoutes(
    routes.map(({ pattern, module }) => compileRoute(pattern, module)),
  );
  return (c, next) => {
    c.set("services", services);
    return routeApiRequest(compiledRoutes, c, next);
  };
}

async function routeApiRequest(
  compiledRoutes: CompiledRoute[],
  c: ApiContext,
  next: Next,
): Promise<Response | undefined> {
  const pathname = c.req.path;
  if (!isApiPath(pathname)) {
    await next();
    return;
  }

  const match = matchRoute(compiledRoutes, pathname);
  if (!match) {
    setHttpRoute(c.req.raw, UNMATCHED_ROUTE);
    return jsonError(404, "Not found");
  }
  setHttpRoute(c.req.raw, match.pattern);
  c.set("params", match.params);

  const method = c.req.method.toUpperCase();
  if (isCrossSiteForgery(c, method)) {
    return jsonError(403, "Cross-origin request rejected");
  }

  const caller = {
    ip: clientIp(c),
    jobToken: c.req.header("x-job-token"),
    spaceId: c.req.header("x-space-id") ?? match.params.spaceId,
  };

  const address = checkAddressRateLimit(caller);
  if (address && !address.allowed) {
    logRateLimit(pathname, method, address);
    return rateLimitedResponse(address);
  }

  const handler = resolveHandler(match.module, method);
  if (!handler) {
    const allowed = Object.keys(match.module)
      .filter((key) => key !== "ALL")
      .join(", ");
    return Response.json(
      { error: "Method not allowed" },
      { status: 405, headers: { Allow: allowed } },
    );
  }

  try {
    const { limit, result, setCookie } = await requestScope.within(() =>
      withAttributionScope(async () => {
        if (!(await hostServesRequest(c, match.pattern))) {
          const refused = jsonError(403, "Not available at the address of this space");
          return { limit: null, result: refused, setCookie: undefined };
        }
        const setCookie = await hydrateRequestContext(c);
        const limit = checkRateLimit({
          ...caller,
          pattern: match.pattern,
          method,
          userId: c.var.user?.id,
        });
        if (limit && !limit.allowed) {
          logRateLimit(pathname, method, limit);
          return { limit, result: rateLimitedResponse(limit), setCookie };
        }
        return { limit, result: await handler(c), setCookie };
      }),
    );

    if (!(result instanceof Response)) {
      appLogger.error("API handler returned a non-Response value", { path: pathname });
      return jsonError(500, "Internal server error");
    }

    const response = withSetCookie(result, setCookie);
    return limit ? withRateLimitHeaders(response, limit) : response;
  } catch (error) {
    if (error instanceof AclFailure) {
      return aclFailureResponse(error);
    }
    appLogger.error("Unhandled API route error", { path: pathname, error });
    return jsonError(500, "Internal server error");
  }
}
