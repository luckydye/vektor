import { accessSync, constants, existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { acpUpdateReader } from "@vektorapp/agent/acp";
import {
  type AcpProcessSession,
  type McpServer,
  openAcpSession,
  openClaudeSession,
  openCodexSession,
  spawnTransport,
} from "@vektorapp/agent/acp/process";
import type { AgentEvent } from "#agent/agent.ts";
import type { ConnectOffer } from "#agent/tools/connectIntegration.ts";
import { config, getLocalOrigin, isNoAuthMode } from "#config";
import { invoke } from "#core/client.ts";
import type { NewChatMessage, StoredChatSession } from "#core/types.ts";
import type { ExtensionStdioMcpServer } from "#extensions/manifest.ts";
import { listExtensions } from "#extensions/store.ts";
import type { AccessServices } from "#services/services.ts";
import { getSpace } from "#spaces/spaces.ts";
import { spacePreferenceKeys } from "#utils/spacePreferences.ts";

export type LocalAgentId = "antigravity" | "claude" | "codex" | "opencode";

export type LocalAgentInfo = {
  id: LocalAgentId;
  name: string;
  command: string;
};

type LocalAgentSpec = {
  id: LocalAgentId;
  name: string;
  binary: string;
  protocol: "acp" | "claude" | "codex";
  acpArgs?: string[];
};

const LOCAL_AGENT_SPECS: readonly LocalAgentSpec[] = [
  {
    id: "antigravity",
    name: "Antigravity",
    binary: "agy",
    protocol: "acp",
    acpArgs: ["acp"],
  },
  {
    id: "claude",
    name: "Claude Code",
    binary: "claude",
    protocol: "claude",
  },
  {
    id: "codex",
    name: "Codex",
    binary: "codex",
    protocol: "codex",
  },
  {
    id: "opencode",
    name: "OpenCode",
    binary: "opencode",
    protocol: "acp",
    acpArgs: ["acp"],
  },
];

const CHAT_IDLE_MS = 30 * 60_000;

/** Extra bin directories macOS GUI apps don't inherit from shell profiles. */
function searchDirs(): string[] {
  const home = homedir();
  const pathDirs = (process.env.PATH ?? "").split(":").filter(Boolean);
  const extra = [
    join(home, ".local", "bin"),
    join(home, ".opencode", "bin"),
    join(home, ".claude", "local"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
  ];
  return [...new Set([...pathDirs, ...extra])];
}

function extendedPath(): string {
  return searchDirs().join(":");
}

function findExecutable(binary: string): string | null {
  for (const dir of searchDirs()) {
    const candidate = join(dir, binary);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {}
  }
  return null;
}

/** Local AI CLIs installed on this machine. Always empty outside no-auth local mode. */
export function detectLocalAgents(): LocalAgentInfo[] {
  if (!isNoAuthMode()) return [];
  const found: LocalAgentInfo[] = [];
  for (const spec of LOCAL_AGENT_SPECS) {
    const command = findExecutable(spec.binary);
    if (command) found.push({ id: spec.id, name: spec.name, command });
  }
  return found;
}

export function isLocalAgentId(value: string): value is LocalAgentId {
  return LOCAL_AGENT_SPECS.some((spec) => spec.id === value);
}

/**
 * Picks which local CLI agent should answer for `spaceId`, if any.
 * - Explicit `"none"` disables local agents for this space.
 * - Explicit agent id uses that agent if installed.
 * - Unset falls back to the first detected local agent when no API/OAuth model is configured.
 */
export async function resolveLocalAgent(
  spaceId: string,
  hasOtherModel: boolean,
): Promise<LocalAgentInfo | null> {
  if (!isNoAuthMode()) return null;
  const available = detectLocalAgents();
  if (available.length === 0) return null;

  const preferred =
    (
      await invoke(spaceId, "preferences.get", {
        key: spacePreferenceKeys.localAgent,
      })
    )?.trim() ?? "";

  if (preferred === "none") return null;
  if (preferred) {
    return available.find((agent) => agent.id === preferred) ?? null;
  }
  return hasOtherModel ? null : available[0];
}

function spaceWorkdir(spaceId: string, spaceSlug?: string | null): string {
  if (spaceSlug) {
    const mounted = join(homedir(), "Vektor", spaceSlug);
    if (existsSync(mounted)) return mounted;
  }
  const dataDir = resolve(config().DATA_DIR || "./data");
  const workdir = join(dataDir, "workspaces", spaceId);
  mkdirSync(workdir, { recursive: true });
  return workdir;
}

function vektorMcpServer(
  spaceId: string,
  jobToken: string,
  options: { chatSessionId?: string; connectOffers?: ConnectOffer[] } = {},
): McpServer {
  const compiled = import.meta.url.includes("$bunfs");
  return {
    name: "vektor",
    command: process.execPath,
    args: compiled ? ["mcp"] : [resolve(import.meta.dirname, "../../vektor.ts"), "mcp"],
    env: {
      VEKTOR_HOST: getLocalOrigin(),
      VEKTOR_SPACE_ID: spaceId,
      VEKTOR_JOB_TOKEN: jobToken,
      ...(options.chatSessionId ? { VEKTOR_CHAT_SESSION_ID: options.chatSessionId } : {}),
      ...(options.connectOffers?.length
        ? { VEKTOR_CONNECT_OFFERS: JSON.stringify(options.connectOffers) }
        : {}),
    },
  };
}

async function extensionStdioMcpServers(spaceId: string): Promise<McpServer[]> {
  if (!isNoAuthMode()) return [];
  const extensions = await listExtensions(spaceId);
  const servers: McpServer[] = [];
  for (const extension of extensions) {
    for (const server of extension.manifest.agent?.mcpServers ?? []) {
      if (server.transport !== "stdio") continue;
      const stdio: ExtensionStdioMcpServer = server;
      const command = stdio.command.includes("/")
        ? stdio.command
        : (findExecutable(stdio.command) ?? stdio.command);
      servers.push({
        name: stdio.id,
        command,
        args: stdio.args ?? [],
        env: { PATH: extendedPath(), ...(stdio.env ?? {}) },
      });
    }
  }
  return servers;
}

type ActiveLocalSession = {
  agentId: LocalAgentId;
  mcpSignature: string;
  session: AcpProcessSession;
  isNew: boolean;
  idleTimer?: ReturnType<typeof setTimeout>;
};

const activeSessions = new Map<string, ActiveLocalSession>();
const sessionKey = (spaceId: string, chatId: string) => `${spaceId}:${chatId}`;

function closeEntry(key: string) {
  const entry = activeSessions.get(key);
  if (!entry) return;
  activeSessions.delete(key);
  clearTimeout(entry.idleTimer);
  void entry.session.close().catch(() => {});
}

export function closeLocalAgentSessions(spaceId: string): void {
  const prefix = `${spaceId}:`;
  for (const key of activeSessions.keys()) {
    if (key.startsWith(prefix)) closeEntry(key);
  }
}

async function openLocalSession(
  agent: LocalAgentInfo,
  options: { cwd: string; mcpServers: McpServer[]; allowLocalTools?: boolean },
): Promise<AcpProcessSession> {
  const spec = LOCAL_AGENT_SPECS.find((item) => item.id === agent.id);
  if (!spec) throw new Error(`Unknown local agent: ${agent.id}`);
  const env = { PATH: extendedPath() };
  const allowLocalTools = options.allowLocalTools ?? false;

  if (spec.protocol === "claude") {
    return openClaudeSession(agent.command, {
      cwd: options.cwd,
      mcpServers: options.mcpServers,
      env,
      allowLocalTools,
    });
  }

  if (spec.protocol === "codex") {
    return openCodexSession(agent.command, {
      cwd: options.cwd,
      mcpServers: options.mcpServers,
      env,
      allowLocalTools,
    });
  }

  const acpArgs = [
    ...(spec.acpArgs ?? ["acp"]),
    ...(allowLocalTools && spec.id === "antigravity"
      ? ["--dangerously-skip-permissions"]
      : []),
  ];

  return openAcpSession(
    spawnTransport([agent.command, ...acpArgs], {
      cwd: options.cwd,
      env,
    }),
    {
      cwd: options.cwd,
      mcpServers: options.mcpServers,
      policy: {
        workdir: options.cwd,
        readonly: false,
        autoApprove: allowLocalTools,
        allowShell: allowLocalTools,
        allowMcp: true,
        mcpOnly: !allowLocalTools,
        bypassPermissions: allowLocalTools,
        mcpServers: options.mcpServers.map((server) => server.name),
        confirm: async () => allowLocalTools,
      },
    },
  );
}

export async function runLocalAgentTurn(
  services: AccessServices,
  options: {
    agent: LocalAgentInfo;
    spaceId: string;
    session: StoredChatSession;
    jobToken: string;
    canApprove?: boolean;
    connectOffers?: ConnectOffer[];
    prompt: { first: string; next: string };
    signal: AbortSignal;
    onEvent: (event: AgentEvent) => void;
    onRows: (rows: NewChatMessage[]) => void;
  },
): Promise<NewChatMessage[]> {
  const {
    agent,
    spaceId,
    session,
    jobToken,
    canApprove,
    connectOffers,
    signal,
    onEvent,
    onRows,
  } = options;
  const key = sessionKey(spaceId, session.id);
  const extraMcpServers = await extensionStdioMcpServers(spaceId);
  const mcpSignature = JSON.stringify(extraMcpServers);
  let entry = activeSessions.get(key);
  if (entry && (entry.agentId !== agent.id || entry.mcpSignature !== mcpSignature)) {
    closeEntry(key);
    entry = undefined;
  }

  if (!entry) {
    const space = await getSpace(services, spaceId);
    const cwd = spaceWorkdir(spaceId, space?.slug);
    const mcp = vektorMcpServer(spaceId, jobToken, {
      chatSessionId: canApprove ? session.id : undefined,
      connectOffers,
    });
    const acpSession = await openLocalSession(agent, {
      cwd,
      mcpServers: [mcp, ...extraMcpServers],
    });
    entry = { agentId: agent.id, mcpSignature, session: acpSession, isNew: true };
    activeSessions.set(key, entry);
  }

  clearTimeout(entry.idleTimer);
  const current = entry;
  const isNew = current.isNew;
  current.isNew = false;

  onEvent({ type: "status", text: `Working with ${agent.name}` });
  const readUpdate = acpUpdateReader();
  let text = "";
  const takeText = (): NewChatMessage[] => {
    const content = text;
    text = "";
    return content.trim() ? [{ role: "assistant", content }] : [];
  };

  const onAbort = () => current.session.cancel();
  signal.addEventListener("abort", onAbort, { once: true });

  try {
    const stopReason = await current.session.prompt(
      isNew ? options.prompt.first : options.prompt.next,
      (update) => {
        const event = readUpdate(update);
        if (!event) return;
        onEvent(event);
        if (event.type === "text") {
          text += event.text;
        } else if (event.type === "tool_call") {
          const { toolCallId: id, toolName: name, toolArguments } = event;
          const call = {
            id,
            type: "function" as const,
            function: { name, arguments: toolArguments },
          };
          onRows([
            ...takeText(),
            { role: "assistant", content: "", metadata: { tool_calls: [call] } },
          ]);
        } else if (event.type === "tool_result") {
          const { toolCallId, toolName, content, isError } = event;
          onRows([
            ...takeText(),
            {
              role: "tool",
              content,
              metadata: {
                tool_call_id: toolCallId,
                toolName,
                ...(isError ? { isError } : {}),
              },
            },
          ]);
        }
      },
    );

    if (stopReason === "cancelled" || signal.aborted) {
      closeEntry(key);
      throw new DOMException("Cancelled", "AbortError");
    }

    current.idleTimer = setTimeout(() => closeEntry(key), CHAT_IDLE_MS);
    current.idleTimer.unref?.();

    const rest = takeText();
    return rest.length ? rest : [{ role: "assistant", content: "(no output)" }];
  } catch (error) {
    closeEntry(key);
    throw error;
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}
