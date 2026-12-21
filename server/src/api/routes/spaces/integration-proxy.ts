import { verifyAccess } from "#acl/guards.ts";
import { parseJobToken } from "#acl/jobToken.ts";
import { Permission, ResourceType } from "#acl/permissions.ts";
import { resolveProviderUrl } from "#ai/ollama.ts";
import {
  badRequestResponse,
  forbiddenResponse,
  jsonResponse,
  requireParam,
  requireUser,
  unauthorizedResponse,
  withApiErrorHandling,
} from "#api/http.ts";
import type { ApiContext, ApiRouteHandler } from "#api/server/types.ts";
import { getOAuthIntegrationCredentialForUser } from "#core/oauthIntegrations.ts";
import {
  buildIntegrationApiUrl,
  InvalidIntegrationUrlError,
} from "#integrations/apiUrl.ts";
import {
  getOAuthProviderConfiguration,
  resolveIntegrationAccessToken,
} from "#integrations/oauthProviders.ts";
import type { Platform } from "#platform/platform.ts";

type IntegrationProxyRequest = {
  method?: string;
  path?: string;
  headers?: Record<string, unknown>;
  body?: string;
};

const ALLOWED_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE"]);
const FORWARDED_HEADERS = new Set(["accept", "content-type"]);

async function resolveUserId(context: ApiContext, spaceId: string): Promise<string> {
  const jobToken = context.req.raw.headers.get("X-Job-Token");
  if (jobToken) {
    const parsed = parseJobToken(jobToken, spaceId);
    if (!parsed?.userId) {
      throw unauthorizedResponse();
    }
    await verifyAccess(
      context.var.platform,
      spaceId,
      { type: ResourceType.SPACE, id: spaceId },
      parsed.userId,
      Permission.VIEWER,
    );
    return parsed.userId;
  }

  const user = requireUser(context);
  await verifyAccess(
    context.var.platform,
    spaceId,
    { type: ResourceType.SPACE, id: spaceId },
    user.id,
    Permission.VIEWER,
  );
  return user.id;
}

function normalizeProxyHeaders(rawHeaders: Record<string, unknown> | undefined): Headers {
  const headers = new Headers();
  headers.set("Accept", "application/json");

  for (const [name, value] of Object.entries(rawHeaders ?? {})) {
    if (typeof value !== "string") {
      continue;
    }
    const normalized = name.trim().toLowerCase();
    if (!FORWARDED_HEADERS.has(normalized)) {
      continue;
    }
    if (value.trim()) {
      headers.set(name, value);
    }
  }

  return headers;
}

/**
 * Call the provider's API with the space's stored credentials
 *
 * @tag Integrations
 * @jobToken
 * @body
 */
export const POST: ApiRouteHandler = (context) =>
  withApiErrorHandling(
    async () => {
      const spaceId = requireParam(context.var.params, "spaceId");
      const providerParam = requireParam(context.var.params, "provider");
      const userId = await resolveUserId(context, spaceId);

      const body = (await context.req.raw
        .json()
        .catch(() => null)) as IntegrationProxyRequest | null;
      if (!body || typeof body !== "object") {
        throw badRequestResponse("Invalid JSON body");
      }

      const method = (body.method ?? "GET").toUpperCase();
      if (!ALLOWED_METHODS.has(method)) {
        throw badRequestResponse("method must be one of GET, POST, PUT, PATCH, DELETE");
      }
      if (typeof body.path !== "string") {
        throw badRequestResponse("path is required");
      }
      if (body.body !== undefined && typeof body.body !== "string") {
        throw badRequestResponse("body must be a string");
      }

      const providerConfig = await getOAuthProviderConfiguration(
        context.var.platform,
        spaceId,
        providerParam,
      );
      if (!providerConfig) {
        throw badRequestResponse("Unsupported integration provider");
      }
      if (!providerConfig.configured) {
        throw badRequestResponse(
          `${providerParam} is not configured: missing ${providerConfig.missing.join(", ")}`,
        );
      }

      const store = { platform: context.var.platform, spaceId };
      const credential = await getOAuthIntegrationCredentialForUser(
        store,
        userId,
        providerParam,
      );
      if (!credential) {
        throw badRequestResponse(`${providerParam} is not connected for this user`);
      }
      if (credential.userId !== userId) {
        throw forbiddenResponse("Integration credential does not belong to this user");
      }

      const accessToken = await resolveIntegrationAccessToken(
        context.var.platform,
        spaceId,
        credential,
        providerConfig.config,
      );

      const headers = normalizeProxyHeaders(body.headers);
      headers.set("Authorization", `Bearer ${accessToken}`);

      const response = await context.var.platform.fetch(
        buildIntegrationApiUrl(providerConfig.config, body.path).href,
        {
          method,
          headers,
          body: method === "GET" || method === "DELETE" ? undefined : body.body,
          redirect: "manual",
        },
        resolveProviderUrl,
      );

      const responseText = await response.text();
      const responseHeaders: Record<string, string> = {};
      for (const [name, value] of response.headers.entries()) {
        if (
          [
            "content-type",
            "location",
            "link",
            "x-next-page",
            "x-page",
            "x-per-page",
            "x-total",
            "x-total-pages",
          ].includes(name.toLowerCase())
        ) {
          responseHeaders[name] = value;
        }
      }

      return jsonResponse({
        ok: response.ok,
        status: response.status,
        statusText: response.statusText,
        headers: responseHeaders,
        body: responseText,
      });
    },
    {
      fallbackMessage: "Failed to proxy integration request",
      onError: (error) =>
        error instanceof InvalidIntegrationUrlError
          ? badRequestResponse(error.message)
          : undefined,
    },
  );
