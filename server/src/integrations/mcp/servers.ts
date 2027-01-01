import { createHash } from "node:crypto";
import { invoke } from "#core/client.ts";
import type { ExtensionHttpMcpServer } from "#extensions/manifest.ts";
import { listExtensions } from "#extensions/store.ts";
import {
  getOAuthProviderConfiguration,
  resolveIntegrationAccessToken,
} from "#integrations/oauthProviders.ts";
import type { SafeFetch } from "#utils/ssrf.ts";
import { callMcpTool, connectMcp, type McpClient } from "./client.ts";

export type McpToolRef = { server: string; tool: string };

/** The MCP tools a turn has, as the agent worker needs to know them. */
export type McpSurface = {
  tools: Array<{
    ref: McpToolRef;
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  }>;
  instructions: string[];
};

/** Whose accounts a turn may use, and which of them exist. */
type McpCaller = { spaceId: string; userId: string | null; connected: string[] };

const CONNECTION_TTL_MS = 10 * 60_000;
const FAILURE_TTL_MS = 60_000;
const MAX_NAME_LENGTH = 64;
const SECRET_REFERENCE = /\$\{([A-Z][A-Z0-9_]*)\}/g;

const clients = new Map<string, { client: Promise<McpClient>; expiresAt: number }>();

function connection(
  fetch: SafeFetch,
  url: string,
  headers: Record<string, string>,
): Promise<McpClient> {
  const now = Date.now();
  for (const [key, entry] of clients) if (entry.expiresAt <= now) clients.delete(key);

  const key = createHash("sha256")
    .update(JSON.stringify([url, headers]))
    .digest("hex");
  const open = clients.get(key);
  if (open) return open.client;
  const entry = {
    client: connectMcp(fetch, url, headers),
    expiresAt: now + CONNECTION_TTL_MS,
  };
  clients.set(key, entry);
  entry.client.catch(() => {
    entry.expiresAt = Date.now() + FAILURE_TTL_MS;
  });
  return entry.client;
}

async function secretHeaders(
  spaceId: string,
  headers: Record<string, string>,
): Promise<Record<string, string>> {
  const resolved: Record<string, string> = {};
  for (const [name, template] of Object.entries(headers)) {
    const values = new Map<string, string>();
    for (const [, secret] of template.matchAll(SECRET_REFERENCE)) {
      const value = await invoke(spaceId, "secrets.value", { name: secret });
      if (!value) throw new Error(`the space has no ${secret} secret`);
      values.set(secret, value);
    }
    resolved[name] = template.replace(
      SECRET_REFERENCE,
      (_match, secret: string) => values.get(secret) as string,
    );
  }
  return resolved;
}

async function connectServer(
  fetch: SafeFetch,
  { spaceId, userId }: McpCaller,
  server: ExtensionHttpMcpServer,
): Promise<McpClient> {
  const headers = await secretHeaders(spaceId, server.headers ?? {});
  if (!server.integration) return await connection(fetch, server.url, headers);

  const provider = await getOAuthProviderConfiguration(spaceId, server.integration);
  if (!provider?.configured) throw new Error(`${server.integration} is not configured`);
  const resolvedUrl = server.url.replaceAll(
    "{instance}",
    provider.config.instanceUrl ?? "",
  );
  const allowedOriginSource =
    provider.config.instanceUrl ??
    provider.config.userInfoUrl ??
    provider.config.tokenUrl;
  if (
    !URL.canParse(resolvedUrl) ||
    !allowedOriginSource ||
    !URL.canParse(allowedOriginSource) ||
    new URL(resolvedUrl).origin !== new URL(allowedOriginSource).origin
  ) {
    throw new Error(
      `MCP server '${server.id}' URL must match ${server.integration}'s configured origin`,
    );
  }
  const credential = userId
    ? await invoke(spaceId, "oauth.credential", { userId, provider: server.integration })
    : null;
  if (!credential) throw new Error(`${server.integration} is not connected`);
  const token = await resolveIntegrationAccessToken(
    fetch,
    spaceId,
    credential,
    provider.config,
  );
  return await connection(fetch, resolvedUrl, {
    ...headers,
    Authorization: `Bearer ${token}`,
  });
}

/** Two extensions may name a server alike, so a server is known by both ids. */
async function mcpServers({ spaceId, connected }: McpCaller) {
  const extensions = await listExtensions(spaceId);
  return extensions.flatMap((extension) =>
    (extension.manifest.agent?.mcpServers ?? [])
      .filter((server): server is ExtensionHttpMcpServer => server.transport === "http")
      .filter((server) => !server.integration || connected.includes(server.integration))
      .map((server) => ({ id: `${extension.id}/${server.id}`, server })),
  );
}

function toolName(server: string, tool: string, used: Set<string>): string {
  const plain = `mcp_${server}_${tool}`.replace(/[^\w-]/g, "_");
  const isUsable = plain.length <= MAX_NAME_LENGTH && !used.has(plain);
  const hash = createHash("sha256").update(`${server}/${tool}/${used.size}`);
  const name = isUsable
    ? plain
    : `${plain.slice(0, MAX_NAME_LENGTH - 9)}_${hash.digest("hex").slice(0, 8)}`;
  used.add(name);
  return name;
}

/** A server that cannot be reached is named in the instructions, so the agent can say what is missing. */
export async function mcpSurface(
  fetch: SafeFetch,
  caller: McpCaller,
): Promise<McpSurface> {
  const servers = await mcpServers(caller);
  const opened = await Promise.allSettled(
    servers.map(({ server }) => connectServer(fetch, caller, server)),
  );
  const surface: McpSurface = { tools: [], instructions: [] };
  const used = new Set<string>();
  for (const [index, { id, server }] of servers.entries()) {
    const result = opened[index];
    if (result.status === "rejected") {
      const { reason } = result;
      surface.instructions.push(
        `The MCP server ${server.label} is unavailable: ${reason instanceof Error ? reason.message : String(reason)}`,
      );
      continue;
    }
    const { tools, instructions } = result.value;
    if (instructions) {
      surface.instructions.push(`${server.label}: ${instructions.slice(0, 2_000)}`);
    }
    for (const tool of tools) {
      surface.tools.push({
        ref: { server: id, tool: tool.name },
        name: toolName(server.id, tool.name, used),
        description: `[${server.label}] ${tool.description}`,
        parameters: tool.inputSchema,
      });
    }
  }
  return surface;
}

export async function runMcpTool(
  fetch: SafeFetch,
  caller: McpCaller,
  ref: McpToolRef,
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<string> {
  const found = (await mcpServers(caller)).find(({ id }) => id === ref.server);
  if (!found) throw new Error(`The MCP server ${ref.server} is not available`);
  const client = await connectServer(fetch, caller, found.server);
  return await callMcpTool(client, ref.tool, args, signal);
}
