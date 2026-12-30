import { type AgentTool, isToolImage, Workspace } from "@vektorapp/agent";
import { fetchApiByUrl } from "#agent/toolkit/api.ts";
import { assertObject, expectString } from "#agent/toolkit/arguments.ts";
import type { ToolConfig } from "#agent/toolkit/config.ts";
import { bash, bashCommands } from "#agent/tools/bash.ts";
import type { ConnectOffer } from "#agent/tools/connectIntegration.ts";
import { callTool, listTools } from "#agent/tools/index.ts";
import { javascript, javascriptFunctions } from "#agent/tools/javascript.ts";
import { config } from "#config";
import type { PdfReader } from "#files/pdf.ts";
import { runNativeScript } from "#services/bun/scripts.ts";
import type { SafeFetch } from "#utils/ssrf.ts";
import { resolveConfig } from "./resolve.ts";

const PROTOCOL_VERSION = "2026-07-28";
const SUPPORTED_PROTOCOL_VERSIONS = [PROTOCOL_VERSION];
const TOOL_LIST_CACHE_TTL_MS = 300_000;
const DISCOVER_CACHE_TTL_MS = 3_600_000;

const SERVER_INFO = {
  name: "vektor-mcp",
  version: "1.0.0",
};

type JsonRpcId = string | number;

export type JsonRpcRequest = {
  jsonrpc: "2.0";
  id?: JsonRpcId;
  method: string;
  params?: unknown;
};

type McpRequestState = {
  activeRequestIds: Set<JsonRpcId>;
  cancelledRequestIds: Set<JsonRpcId>;
};

export type JsonRpcResponse = {
  jsonrpc: "2.0";
  id: JsonRpcId | null;
  result?: unknown;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
};

function createResult(id: JsonRpcId, result: unknown): JsonRpcResponse {
  return {
    jsonrpc: "2.0",
    id,
    result: {
      ...assertObject(result, "MCP result"),
      resultType: "complete",
      _meta: {
        "io.modelcontextprotocol/serverInfo": SERVER_INFO,
      },
    },
  };
}

function createError(
  id: JsonRpcId | null,
  code: number,
  message: string,
  data?: unknown,
): JsonRpcResponse {
  return {
    jsonrpc: "2.0",
    id,
    error: { code, message, ...(data === undefined ? {} : { data }) },
  };
}

function formatToolResult(result: unknown) {
  if (isToolImage(result)) {
    return {
      content: [
        { type: "text", text: result.description },
        { type: "image", data: result.data, mimeType: result.mediaType },
      ],
    };
  }
  return {
    content: [
      {
        type: "text",
        text: typeof result === "string" ? result : JSON.stringify(result, null, 2),
      },
    ],
  };
}

function createParseErrorResponse(): JsonRpcResponse {
  return createError(null, -32700, "Parse error");
}

function createInvalidParamsError(id: JsonRpcId, message: string): JsonRpcResponse {
  return createError(id, -32602, message);
}

function validateRequestMetadata(id: JsonRpcId, params: unknown): JsonRpcResponse | null {
  let requestParams: Record<string, unknown>;
  let meta: Record<string, unknown>;
  try {
    requestParams = assertObject(params, "request params");
    meta = assertObject(requestParams._meta, "request params._meta");
  } catch (error) {
    return createInvalidParamsError(
      id,
      error instanceof Error ? error.message : String(error),
    );
  }

  const protocolVersion = meta["io.modelcontextprotocol/protocolVersion"];
  if (typeof protocolVersion !== "string") {
    return createInvalidParamsError(
      id,
      "request params._meta.io.modelcontextprotocol/protocolVersion must be a string",
    );
  }

  if (!SUPPORTED_PROTOCOL_VERSIONS.includes(protocolVersion)) {
    return createError(id, -32022, "Unsupported protocol version", {
      supported: SUPPORTED_PROTOCOL_VERSIONS,
      requested: protocolVersion,
    });
  }

  try {
    assertObject(
      meta["io.modelcontextprotocol/clientCapabilities"],
      "request params._meta.io.modelcontextprotocol/clientCapabilities",
    );
  } catch (error) {
    return createInvalidParamsError(
      id,
      error instanceof Error ? error.message : String(error),
    );
  }

  if (meta["io.modelcontextprotocol/clientInfo"] !== undefined) {
    try {
      const clientInfo = assertObject(
        meta["io.modelcontextprotocol/clientInfo"],
        "request params._meta.io.modelcontextprotocol/clientInfo",
      );
      expectString(clientInfo, "name");
      expectString(clientInfo, "version");
    } catch (error) {
      return createInvalidParamsError(
        id,
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  return null;
}

function createDiscoveryResult() {
  return {
    supportedVersions: SUPPORTED_PROTOCOL_VERSIONS,
    capabilities: {
      tools: {},
    },
    ttlMs: DISCOVER_CACHE_TTL_MS,
    cacheScope: "public" as const,
  };
}

/** The `bash` and `javascript` tools, shared by every request of this MCP process. */
export type Sandbox = {
  tools: AgentTool[];
  run(name: string, args: Record<string, unknown>): Promise<unknown>;
};

/**
 * The same sandboxed workspace Vektor's own agent works in: an in-memory shell with the
 * `vektor` command, and a script VM. Nothing in it touches the machine it runs on.
 */
export function createSandbox(
  configRef: { current: ToolConfig },
  fetch: SafeFetch,
): Sandbox {
  let opening: Promise<Workspace> | null = null;
  const open = () =>
    (opening ??= Workspace.open({
      fetch,
      loadShell: () => import("just-bash"),
      commands: bashCommands(configRef, {
        host: {
          runIntegrationCommand: () =>
            Promise.reject(
              new Error(
                "Integration commands do not work in this sandbox. Use the integration_api_request tool instead.",
              ),
            ),
        },
        userId: null,
        integrationCommands: [],
      }),
      javascript: { run: runNativeScript, functions: javascriptFunctions(configRef) },
    }));

  const tools = [bash, javascript];
  return {
    tools,
    async run(name, args) {
      const tool = tools.find((candidate) => candidate.name === name);
      if (!tool || !("run" in tool)) throw new Error(`Unknown tool: ${name}`);
      return await tool.run(args, { workspace: await open(), endTurn: () => {} });
    },
  };
}

export async function handleMcpRequest(
  config: ToolConfig,
  request: JsonRpcRequest,
  sandbox?: Sandbox,
): Promise<JsonRpcResponse> {
  if (request.jsonrpc !== "2.0" || typeof request.method !== "string") {
    return createError(null, -32600, "Invalid Request");
  }
  if (typeof request.id !== "string" && typeof request.id !== "number") {
    return createError(null, -32600, "Request ID must be a string or number");
  }

  // Standard MCP handshake and liveness (used by external ACP/MCP clients such as agy, claude, opencode).
  if (request.method === "initialize") {
    const params =
      request.params &&
      typeof request.params === "object" &&
      !Array.isArray(request.params)
        ? (request.params as Record<string, unknown>)
        : {};
    const requestedVersion =
      typeof params.protocolVersion === "string" ? params.protocolVersion : "2024-11-05";
    return {
      jsonrpc: "2.0",
      id: request.id,
      result: {
        protocolVersion: requestedVersion,
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      },
    };
  }
  if (request.method === "ping") {
    return { jsonrpc: "2.0", id: request.id, result: {} };
  }

  const hasVektorMeta =
    request.method === "server/discover" ||
    (request.params !== undefined &&
      typeof request.params === "object" &&
      request.params !== null &&
      !Array.isArray(request.params) &&
      Object.hasOwn(request.params, "_meta"));

  if (hasVektorMeta) {
    const metadataError = validateRequestMetadata(request.id, request.params);
    if (metadataError) return metadataError;
  }

  switch (request.method) {
    case "server/discover": {
      const params = assertObject(request.params, "server/discover params");
      if (Object.keys(params).some((key) => key !== "_meta")) {
        return createInvalidParamsError(
          request.id,
          "server/discover accepts no parameters other than _meta",
        );
      }
      return createResult(request.id, createDiscoveryResult());
    }
    case "tools/list": {
      const params =
        request.params === undefined
          ? {}
          : assertObject(request.params, "tools/list params");
      if (Object.keys(params).some((key) => key !== "_meta" && key !== "cursor")) {
        return createInvalidParamsError(
          request.id,
          "tools/list contains an unknown parameter",
        );
      }
      if (params.cursor !== undefined) {
        if (typeof params.cursor !== "string") {
          return createInvalidParamsError(
            request.id,
            "tools/list cursor must be a string",
          );
        }
        return createInvalidParamsError(request.id, "Invalid tools/list cursor");
      }
      const tools = [
        ...listTools(config),
        ...(sandbox?.tools ?? []).map(({ name, description, parameters }) => ({
          name,
          description,
          inputSchema: parameters,
        })),
      ];
      tools.sort((left, right) => left.name.localeCompare(right.name));
      return hasVektorMeta
        ? createResult(request.id, {
            tools,
            ttlMs: TOOL_LIST_CACHE_TTL_MS,
            cacheScope: "private",
          })
        : { jsonrpc: "2.0", id: request.id, result: { tools } };
    }
    case "tools/call": {
      let name: string;
      let args: Record<string, unknown>;
      try {
        const params = assertObject(request.params, "tools/call params");
        const allowedParams = new Set([
          "_meta",
          "arguments",
          "inputResponses",
          "name",
          "requestState",
        ]);
        if (Object.keys(params).some((key) => !allowedParams.has(key))) {
          return createInvalidParamsError(
            request.id,
            "tools/call contains an unknown parameter",
          );
        }
        name = expectString(params, "name");
        args =
          params.arguments === undefined
            ? {}
            : assertObject(params.arguments, "tools/call arguments");
      } catch (error) {
        return createInvalidParamsError(
          request.id,
          error instanceof Error ? error.message : String(error),
        );
      }

      const sandboxTool = sandbox?.tools.find((tool) => tool.name === name);
      if (!sandboxTool && !listTools(config).some((tool) => tool.name === name)) {
        return createInvalidParamsError(request.id, `Unknown tool: ${name}`);
      }

      try {
        const result =
          sandboxTool && sandbox
            ? await sandbox.run(sandboxTool.name, args)
            : await callTool(config, name, args);
        const formatted = formatToolResult(result);
        return hasVektorMeta
          ? createResult(request.id, formatted)
          : { jsonrpc: "2.0", id: request.id, result: formatted };
      } catch (error) {
        const failure = {
          content: [
            {
              type: "text",
              text: error instanceof Error ? error.message : String(error),
            },
          ],
          isError: true,
        };
        return hasVektorMeta
          ? createResult(request.id, failure)
          : { jsonrpc: "2.0", id: request.id, result: failure };
      }
    }
    default:
      return createError(request.id, -32601, `Method not found: ${request.method}`);
  }
}

function writeResponse(response: JsonRpcResponse): void {
  process.stdout.write(`${JSON.stringify(response)}\n`);
}

function handleCancelledNotification(
  params: unknown,
  requestState: McpRequestState,
): void {
  try {
    const requestId = assertObject(params, "cancelled notification params").requestId;
    if (
      (typeof requestId === "string" || typeof requestId === "number") &&
      requestState.activeRequestIds.has(requestId)
    ) {
      requestState.cancelledRequestIds.add(requestId);
    }
  } catch {}
}

async function handleLine(
  line: string,
  mcpConfig: ToolConfig,
  requestState: McpRequestState,
  sandbox: Sandbox,
): Promise<void> {
  const trimmed = line.trim();
  if (!trimmed) return;

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed) as unknown;
  } catch {
    writeResponse(createParseErrorResponse());
    return;
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    writeResponse(createError(null, -32600, "Invalid Request"));
    return;
  }

  const request = parsed as JsonRpcRequest;
  if (!Object.hasOwn(parsed, "id")) {
    if (request.jsonrpc === "2.0" && request.method === "notifications/cancelled") {
      handleCancelledNotification(request.params, requestState);
    }
    return;
  }

  if (typeof request.id !== "string" && typeof request.id !== "number") {
    writeResponse(createError(null, -32600, "Request ID must be a string or number"));
    return;
  }

  requestState.activeRequestIds.add(request.id);
  try {
    const response = await handleMcpRequest(mcpConfig, request, sandbox);
    if (!requestState.cancelledRequestIds.delete(request.id)) {
      writeResponse(response);
    }
  } catch {
    if (!requestState.cancelledRequestIds.delete(request.id)) {
      writeResponse(createError(request.id, -32603, "Internal error"));
    }
  } finally {
    requestState.activeRequestIds.delete(request.id);
  }
}

function parseConnectOffersEnv(raw: string | undefined): ConnectOffer[] | undefined {
  if (!raw?.trim()) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) && parsed.length > 0
      ? (parsed as ConnectOffer[])
      : undefined;
  } catch {
    return undefined;
  }
}

export async function commandMcp(fetch: SafeFetch, pdf: PdfReader): Promise<void> {
  const { host, token, spaceId } = await resolveConfig();
  const chatSessionId = process.env.VEKTOR_CHAT_SESSION_ID?.trim() || undefined;
  const connectOffers = parseConnectOffersEnv(process.env.VEKTOR_CONNECT_OFFERS);
  const mcpConfig: ToolConfig = {
    fetch,
    fetchApi: fetchApiByUrl,
    pdf,
    apiUrl: host,
    spaceId,
    accessToken: token,
    ...(config().CLI_JOB_TOKEN ? { jobToken: config().CLI_JOB_TOKEN } : {}),
    ...(chatSessionId ? { chatSessionId } : {}),
    ...(connectOffers ? { connectOffers } : {}),
    connectedProviders: [],
    localFiles: true,
  };
  const sandbox = createSandbox({ current: mcpConfig }, fetch);

  const decoder = new TextDecoder();
  let buffer = "";
  const requestState: McpRequestState = {
    activeRequestIds: new Set(),
    cancelledRequestIds: new Set(),
  };
  const pending = new Set<Promise<void>>();

  function handleNextLine(line: string): void {
    const handling = handleLine(line, mcpConfig, requestState, sandbox);
    pending.add(handling);
    void handling.finally(() => pending.delete(handling));
  }

  for await (const chunk of process.stdin) {
    buffer += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });

    let newlineIndex = buffer.indexOf("\n");
    while (newlineIndex >= 0) {
      const line = buffer.slice(0, newlineIndex);
      buffer = buffer.slice(newlineIndex + 1);
      handleNextLine(line);
      newlineIndex = buffer.indexOf("\n");
    }
  }

  buffer += decoder.decode();
  handleNextLine(buffer);
  await Promise.all(pending);
}
