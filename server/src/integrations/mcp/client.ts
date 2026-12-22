import { resolveProviderUrl } from "#integrations/providerFetch.ts";
import type { SafeFetch } from "#utils/ssrf.ts";
import { headerParams, headersFromArguments, headerValue } from "./headerParams.ts";
import {
  CLIENT_INFO,
  isRecord,
  LEGACY_VERSIONS,
  McpHttpError,
  McpRpcError,
  MODERN_VERSION,
} from "./protocol.ts";

const REQUEST_TIMEOUT_MS = 15_000;
const CALL_TIMEOUT_MS = 5 * 60_000;
const MAX_TOOL_PAGES = 50;
const MAX_EVENT_CHARS = 8 * 1024 * 1024;

export type McpTool = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
};

type Connection = {
  fetch: SafeFetch;
  url: string;
  headers: Record<string, string>;
  version: string;
  /** Older servers keep a session, named by them. */
  sessionId: string | null;
};

export type McpClient = Connection & { instructions: string | null; tools: McpTool[] };

const isLegacy = (connection: Connection) => connection.version !== MODERN_VERSION;

async function post(
  connection: Connection,
  message: Record<string, unknown>,
  headers: Record<string, string>,
  signal: AbortSignal,
): Promise<Response> {
  const response = await connection.fetch(
    connection.url,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": connection.version,
        ...(connection.sessionId ? { "Mcp-Session-Id": connection.sessionId } : {}),
        ...headers,
        ...connection.headers,
      },
      body: JSON.stringify({ jsonrpc: "2.0", ...message }),
      redirect: "error",
      signal,
    },
    resolveProviderUrl,
  );
  if (isLegacy(connection)) {
    connection.sessionId = response.headers.get("mcp-session-id") ?? connection.sessionId;
  }
  return response;
}

async function* eventData(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of body) {
    buffer = (buffer + decoder.decode(chunk, { stream: true })).replaceAll("\r\n", "\n");
    if (buffer.length > MAX_EVENT_CHARS) throw new Error("The MCP answer is too large");
    const events = buffer.split("\n\n");
    buffer = events.pop() ?? "";
    for (const event of events) {
      const data = event
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trimStart())
        .join("\n");
      if (data) yield data;
    }
  }
}

async function readAnswer(response: Response, id: string): Promise<unknown> {
  const isStream = response.headers.get("content-type")?.includes("text/event-stream");
  if (response.ok && isStream && response.body) {
    for await (const data of eventData(response.body)) {
      const message: unknown = JSON.parse(data);
      if (isRecord(message) && message.id === id) return message;
    }
    throw new Error("The MCP server closed the stream without an answer");
  }
  const text = await response.text();
  if (response.headers.get("content-type")?.includes("json") && text) {
    const message: unknown = JSON.parse(text);
    if (isRecord(message) && (response.ok || isRecord(message.error))) return message;
  }
  throw new McpHttpError(response.status, text);
}

async function request(
  connection: Connection,
  method: string,
  params: Record<string, unknown>,
  options: { signal?: AbortSignal; headers?: Record<string, string> } = {},
): Promise<Record<string, unknown>> {
  const id = crypto.randomUUID();
  const modern = !isLegacy(connection);
  const _meta = {
    "io.modelcontextprotocol/protocolVersion": connection.version,
    "io.modelcontextprotocol/clientInfo": CLIENT_INFO,
    "io.modelcontextprotocol/clientCapabilities": {},
  };
  const response = await post(
    connection,
    { id, method, params: modern ? { ...params, _meta } : params },
    { ...(modern ? { "Mcp-Method": method } : {}), ...options.headers },
    options.signal ?? AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  );
  const message = await readAnswer(response, id);
  if (!isRecord(message)) throw new Error(`MCP ${method} got no answer`);
  if (isRecord(message.error)) throw new McpRpcError(method, message.error);
  if (!isRecord(message.result)) throw new Error(`MCP ${method} got no result`);
  const { resultType } = message.result;
  if (resultType !== undefined && resultType !== "complete") {
    throw new Error(`MCP ${method} asks for more input, which Vektor cannot give`);
  }
  return message.result;
}

async function openLegacy(connection: Connection, version: string) {
  connection.version = version;
  const server = await request(connection, "initialize", {
    protocolVersion: version,
    capabilities: {},
    clientInfo: CLIENT_INFO,
  });
  const negotiated = String(server.protocolVersion);
  if (!LEGACY_VERSIONS.includes(negotiated)) {
    throw new Error(`The MCP server wants the unsupported protocol ${negotiated}`);
  }
  connection.version = negotiated;
  const accepted = await post(
    connection,
    { method: "notifications/initialized" },
    {},
    AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  );
  if (!accepted.ok) throw new McpHttpError(accepted.status, await accepted.text());
  await accepted.body?.cancel();
  return server;
}

type Discovery =
  | { server: Record<string, unknown>; supported: string[] }
  | { server: null; supported: string[] };

/** Only servers of the current protocol know `server/discover`; how the others refuse it tells them apart. */
async function discover(connection: Connection): Promise<Discovery> {
  try {
    const server = await request(connection, "server/discover", {});
    if (!Array.isArray(server.supportedVersions)) {
      throw new Error("The MCP server names no protocol versions");
    }
    return { server, supported: server.supportedVersions.map(String) };
  } catch (error) {
    if (error instanceof McpRpcError) {
      if (!error.isModern) return { server: null, supported: LEGACY_VERSIONS };
      if (error.supportedVersions.length === 0) throw error;
      return { server: null, supported: error.supportedVersions };
    }
    const isUnknownRequest =
      error instanceof McpHttpError &&
      error.status >= 400 &&
      error.status < 500 &&
      error.status !== 401 &&
      error.status !== 403;
    if (isUnknownRequest) return { server: null, supported: LEGACY_VERSIONS };
    throw error;
  }
}

async function open(connection: Connection): Promise<Record<string, unknown>> {
  const { server, supported } = await discover(connection);
  if (server && supported.includes(MODERN_VERSION)) return server;
  const version = LEGACY_VERSIONS.find((candidate) => supported.includes(candidate));
  if (!version) {
    throw new Error(`The MCP server only speaks ${supported.join(", ")}`);
  }
  return await openLegacy(connection, version);
}

function parseTool(value: unknown): McpTool {
  if (!isRecord(value) || typeof value.name !== "string" || !value.name) {
    throw new Error("The MCP server lists a tool without a name");
  }
  const { name, title, description, inputSchema } = value;
  headerParams(inputSchema);
  return {
    name,
    description: String(description ?? title ?? name),
    inputSchema: isRecord(inputSchema) ? inputSchema : { type: "object", properties: {} },
  };
}

async function listTools(connection: Connection): Promise<McpTool[]> {
  const tools: McpTool[] = [];
  let cursor: unknown;
  for (let page = 0; page < MAX_TOOL_PAGES; page++) {
    const result = await request(connection, "tools/list", cursor ? { cursor } : {});
    if (!Array.isArray(result.tools)) throw new Error("The MCP server lists no tools");
    tools.push(...result.tools.map(parseTool));
    cursor = result.nextCursor;
    if (!cursor) return tools;
  }
  throw new Error(`The MCP server lists more than ${MAX_TOOL_PAGES} pages of tools`);
}

export async function connectMcp(
  fetch: SafeFetch,
  url: string,
  headers: Record<string, string>,
): Promise<McpClient> {
  const connection: Connection = {
    fetch,
    url,
    headers,
    version: MODERN_VERSION,
    sessionId: null,
  };
  const { instructions } = await open(connection);
  const tools = await listTools(connection);
  return Object.assign(connection, {
    instructions: typeof instructions === "string" ? instructions : null,
    tools,
  });
}

function blockText(block: unknown): string {
  if (!isRecord(block)) return String(block);
  if (block.type === "text") return String(block.text);
  const { resource } = block;
  if (isRecord(resource)) return String(resource.text ?? `[resource: ${resource.uri}]`);
  if (block.type === "resource_link") return `[resource: ${block.uri}]`;
  if (block.type === "image" || block.type === "audio") {
    return `[${block.type}: ${block.mimeType}]`;
  }
  return JSON.stringify(block);
}

export async function callMcpTool(
  client: McpClient,
  name: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<string> {
  const tool = client.tools.find((candidate) => candidate.name === name);
  if (!tool) throw new Error(`The MCP server has no tool "${name}"`);
  const timeout = AbortSignal.timeout(CALL_TIMEOUT_MS);
  const result = await request(
    client,
    "tools/call",
    { name, arguments: args },
    {
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      headers: isLegacy(client)
        ? {}
        : {
            "Mcp-Name": headerValue(name),
            ...headersFromArguments(tool.inputSchema, args),
          },
    },
  );
  const content = Array.isArray(result.content) ? result.content : [];
  const text =
    content.map(blockText).join("\n").trim() ||
    (result.structuredContent === undefined
      ? "(no output)"
      : JSON.stringify(result.structuredContent));
  if (result.isError) throw new Error(text);
  return text;
}
