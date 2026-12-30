import { mcpOAuthOrigin } from "@vektorapp/identity";
import {
  AuthenticationRequiredError,
  CredentialRejectedError,
} from "#acl/errors.ts";
import { authenticateJobTokenOrSpaceRole, type CallerCredentials } from "#acl/guards.ts";
import { createJobToken, parseJobToken } from "#acl/jobToken.ts";
import { Permission } from "#acl/permissions.ts";
import type { ToolConfig } from "#agent/toolkit/config.ts";
import {
  badRequestResponse,
  parseJsonBody,
  withApiErrorHandling,
} from "#api/http.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";
import { handleMcpRequest, type JsonRpcRequest, type JsonRpcResponse } from "#cli/mcp.ts";
import { config, getLocalOrigin } from "#config";
import type { AccessServices } from "#services/services.ts";

function jsonRpcResponse(body: JsonRpcResponse): Response {
  const text = JSON.stringify(body);
  return new Response(text, {
    status: 200,
    headers: {
      "Content-Type": "application/json",
      "Content-Length": Buffer.byteLength(text).toString(),
    },
  });
}

/**
 * The 401 that starts the browser sign-in: MCP clients read the
 * `WWW-Authenticate` header, fetch the metadata behind its
 * `resource_metadata` URL and send the person to sign in on the website.
 */
function unauthorizedMcpResponse(): Response {
  const metadataUrl = `${mcpOAuthOrigin(config().SITE_URL)}/.well-known/oauth-protected-resource`;
  const body = JSON.stringify({
    jsonrpc: "2.0",
    error: { code: -32000, message: "Unauthorized: Authentication required" },
    id: null,
  });
  return new Response(body, {
    status: 401,
    headers: {
      "Content-Type": "application/json",
      "Content-Length": Buffer.byteLength(body).toString(),
      "WWW-Authenticate": `Bearer resource_metadata="${metadataUrl}"`,
      "Access-Control-Expose-Headers": "WWW-Authenticate",
    },
  });
}

async function resolveMcpAuth(
  services: AccessServices,
  credentials: CallerCredentials,
  spaceId: string,
): Promise<{ jobToken: string }> {
  const providedJobToken = credentials.jobToken;
  if (providedJobToken) {
    const parsed = parseJobToken(providedJobToken, spaceId);
    if (!parsed) throw new CredentialRejectedError("Invalid job token");
    return { jobToken: providedJobToken };
  }

  const auth = await authenticateJobTokenOrSpaceRole(
    services,
    credentials,
    spaceId,
    Permission.VIEWER,
  );
  const userId = auth.type === "user" ? auth.user.id : (auth.userId ?? null);
  return {
    jobToken: createJobToken(spaceId, userId, { app: "mcp" }),
  };
}

/**
 * Send one MCP JSON-RPC message.
 *
 * The protocol layer is the CLI's: `#cli/mcp.ts` speaks it over stdio for the
 * `vektor mcp` command, and `handleMcpRequest` is the transport-agnostic core
 * both wrap around the same tool surface (`#agent/tools/index.ts`).
 *
 * The space is named by the `X-Space-Id` header or a `?space=<spaceId>` query
 * parameter, since every tool this surface exposes (list/read/write a
 * document, run a workflow, …) is scoped to one. Tools run with whatever
 * access the caller's own credentials — a session, an OAuth access token from
 * signing in on the website (see the OAuth discovery documents under
 * `/.well-known/`), a personal or space access token, or a job token already
 * scoped to this space — actually grant in it. A request with no `id` is a
 * notification and gets a bare `202`, per JSON-RPC.
 *
 * @tag AI
 * @jobToken
 * @note MCP over HTTP: one JSON-RPC 2.0 request per call, the same tool surface (list/read/write documents, run workflows, …) the CLI's `vektor mcp` speaks over stdio. Outside `/api/v1` because MCP clients expect a fixed, version-free endpoint.
 * @body
 */
export const POST: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const spaceId =
      context.req.header("X-Space-Id") ??
      new URL(context.req.raw.url).searchParams.get("space");
    if (!spaceId) {
      const credentials = context.var.credentials;
      const signedIn =
        !!credentials.user || !!credentials.jobToken || !!credentials.authorization;
      // First contact from an MCP client without the space in its URL: send
      // it through the sign-in first, then the space is all that is missing.
      if (!signedIn) return unauthorizedMcpResponse();
      throw badRequestResponse(
        "Name the space with the X-Space-Id header or a ?space=<spaceId> query parameter",
      );
    }

    let jobToken: string;
    try {
      ({ jobToken } = await resolveMcpAuth(
        context.var.services,
        context.var.credentials,
        spaceId,
      ));
    } catch (error) {
      if (
        error instanceof AuthenticationRequiredError ||
        error instanceof CredentialRejectedError
      ) {
        return unauthorizedMcpResponse();
      }
      throw error;
    }

    const request = await parseJsonBody<JsonRpcRequest>(context.req.raw);
    if (!request || typeof request !== "object" || Array.isArray(request)) {
      throw badRequestResponse("Expected a single JSON-RPC request object");
    }

    if (!Object.hasOwn(request, "id")) {
      return new Response(null, { status: 202 });
    }

    const mcpConfig: ToolConfig = {
      fetch: context.var.services.fetch,
      fetchApi: context.var.services.fetchApi,
      pdf: context.var.services.pdf,
      apiUrl: getLocalOrigin(),
      spaceId,
      jobToken,
    };

    return jsonRpcResponse(await handleMcpRequest(mcpConfig, request));
  }, "MCP request failed");
