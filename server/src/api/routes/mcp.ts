import { authenticateJobTokenOrSpaceRole, type CallerCredentials } from "#acl/guards.ts";
import { createJobToken, parseJobToken } from "#acl/jobToken.ts";
import { Permission } from "#acl/permissions.ts";
import type { ToolConfig } from "#agent/toolkit/config.ts";
import {
  badRequestResponse,
  parseJsonBody,
  unauthorizedResponse,
  withApiErrorHandling,
} from "#api/http.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";
import { handleMcpRequest, type JsonRpcRequest, type JsonRpcResponse } from "#cli/mcp.ts";
import { getLocalOrigin } from "#config";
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

async function resolveMcpAuth(
  services: AccessServices,
  credentials: CallerCredentials,
  spaceId: string,
): Promise<{ jobToken: string }> {
  const providedJobToken = credentials.jobToken;
  if (providedJobToken) {
    const parsed = parseJobToken(providedJobToken, spaceId);
    if (!parsed) throw unauthorizedResponse();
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
 * The space is named by the `X-Space-Id` header, the same one
 * `chat/completions` and `chat/acp` read, since every tool this surface
 * exposes (list/read/write a document, run a workflow, …) is scoped to one.
 * Tools run with whatever access the caller's own credentials — a session, a
 * personal or space access token, or a job token already scoped to this space
 * — actually grant in it. A request with no `id` is a notification and gets a
 * bare `202`, per JSON-RPC.
 *
 * @tag AI
 * @jobToken
 * @note MCP over HTTP: one JSON-RPC 2.0 request per call, the same tool surface (list/read/write documents, run workflows, …) the CLI's `vektor mcp` speaks over stdio. Outside `/api/v1` because MCP clients expect a fixed, version-free endpoint.
 * @body
 */
export const POST: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const spaceId = context.req.raw.headers.get("X-Space-Id");
    if (!spaceId) {
      throw badRequestResponse("X-Space-Id header is required");
    }

    const { jobToken } = await resolveMcpAuth(
      context.var.services,
      context.var.credentials,
      spaceId,
    );

    const request = await parseJsonBody<JsonRpcRequest>(context.req.raw);
    if (!request || typeof request !== "object" || Array.isArray(request)) {
      throw badRequestResponse("Expected a single JSON-RPC request object");
    }

    if (!Object.hasOwn(request, "id")) {
      return new Response(null, { status: 202 });
    }

    const mcpConfig: ToolConfig = {
      fetch: context.var.services.fetch,
      pdf: context.var.services.pdf,
      apiUrl: getLocalOrigin(),
      spaceId,
      jobToken,
    };

    return jsonRpcResponse(await handleMcpRequest(mcpConfig, request));
  }, "MCP request failed");
