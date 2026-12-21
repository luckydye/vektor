import { authenticateJobTokenOrSpaceRole, type CallerCredentials } from "#acl/guards.ts";
import { createJobToken, parseJobToken } from "#acl/jobToken.ts";
import { Permission } from "#acl/permissions.ts";
import type { VektorMcpConfig } from "#agent/tools.ts";
import {
  badRequestResponse,
  parseJsonBody,
  unauthorizedResponse,
  withApiErrorHandling,
} from "#api/http.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";
import { handleMcpRequest, type JsonRpcRequest, type JsonRpcResponse } from "#cli/mcp.ts";
import { getLocalOrigin } from "#config";
import type { Platform } from "#platform/platform.ts";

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
  platform: Platform,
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
    platform,
    credentials,
    spaceId,
    Permission.VIEWER,
  );
  const userId = auth.type === "user" ? auth.user.id : (auth.userId ?? null);
  return {
    jobToken: createJobToken(spaceId, userId, { app: "mcp" }),
  };
}

export const POST: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const spaceId = context.req.raw.headers.get("X-Space-Id");
    if (!spaceId) {
      throw badRequestResponse("X-Space-Id header is required");
    }

    const { jobToken } = await resolveMcpAuth(
      context.var.platform,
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

    const mcpConfig: VektorMcpConfig = {
      pdf: context.var.platform.pdf,
      apiUrl: getLocalOrigin(),
      spaceId,
      jobToken,
    };

    return jsonRpcResponse(await handleMcpRequest(mcpConfig, request));
  }, "MCP request failed");
