import {
  type AgentResult,
  type AgentSession,
  AgentTurnError,
  type ChatMessage,
  createAgent,
  type InstanceAIProvider,
  type IntegrationAIProvider,
  type LoadShell,
  type RunScript,
} from "@vektorapp/agent";
import type { AgentEvent } from "#agent/agent.ts";
import { prepareVektorTurn, vektorWorkspace } from "#agent/setup.ts";
import type { AgentSpace, FetchApi, ToolConfig } from "#agent/toolkit/config.ts";
import type { ConnectOffer } from "#agent/tools/connectIntegration.ts";
import type { ScreenContext } from "#agent/tools/readScreen.ts";
import type { AskApproval } from "#agent/tools/requestApproval.ts";
import type { SubagentCall } from "#agent/tools/subagents.ts";
import type { PdfReader } from "#files/pdf.ts";
import { getAIProvider, getImageProvider } from "#integrations/aiConfig.ts";
import type { McpSurface, McpToolRef } from "#integrations/mcp/servers.ts";
import { providerFetch } from "#integrations/providerFetch.ts";
import type { ModelAccess } from "#services/services.ts";
import type { SafeFetch } from "#utils/ssrf.ts";
import type { AgentHost, IntegrationAgentSurface } from "./agent.ts";

export type AgentWorkerProvider =
  | InstanceAIProvider
  | Omit<IntegrationAIProvider, "accessToken">;

type AgentTurnRequest = {
  chatId: string;
  messages: ChatMessage[];
  apiUrl: string;
  spaceId: string;
  documentId?: string;
  skipDocumentContext?: boolean;
  connectedProviders: string[];
  integrationSurface: IntegrationAgentSurface;
  mcp: McpSurface;
  connectOffers: ConnectOffer[];
  canApprove: boolean;
  userProfile?: string;
  timeZone?: string;
  sessionSections?: string;
  spaceSystemPrompt?: string;
  userId?: string | null;
  provider?: AgentWorkerProvider;
  jobToken: string;
  spaces?: AgentSpace[];
  shellSnapshot?: Uint8Array | null;
  allowedTools?: readonly string[];
  idAliases?: Record<string, string>;
  screen?: ScreenContext;
  voiceTurn?: boolean;
  voiceContext?: string;
  subagents: "turn" | "threads" | "none";
};

export type AgentHostCall =
  | { method: "reserveAITokens"; args: [spaceId: string, inputTokens: number] }
  | {
      method: "settleAITokens";
      args: [reservationId: number, actualTokens: number | undefined];
    }
  | {
      method: "runIntegrationCommand";
      args: [Parameters<AgentHost["runIntegrationCommand"]>[0]];
    }
  | { method: "integrationAccessToken"; args: [turnId: number] }
  | {
      method: "callMcpTool";
      args: [turnId: number, ref: McpToolRef, args: Record<string, unknown>];
    }
  | {
      method: "askApproval";
      args: [turnId: number, request: Parameters<AskApproval>[0]];
    }
  | { method: "manageSubagents"; args: [turnId: number, call: SubagentCall] };

export type AgentWorkerRequest =
  | { type: "run"; turnId: number; request: AgentTurnRequest }
  | { type: "abort"; turnId: number }
  | { type: "hostResult"; callId: number; ok: true; value: unknown }
  | { type: "hostResult"; callId: number; ok: false; error: string };

export type AgentWorkerResponse =
  | { type: "event"; turnId: number; event: AgentEvent }
  | {
      type: "step";
      turnId: number;
      messages: ChatMessage[];
      shellSnapshot: Uint8Array | null;
    }
  | {
      type: "done";
      turnId: number;
      result: AgentResult;
      shellSnapshot: Uint8Array | null;
    }
  | {
      type: "failed";
      turnId: number;
      error: string;
      aborted: boolean;
      messages: ChatMessage[] | null;
    }
  | ({ type: "hostCall"; callId: number } & AgentHostCall);

type ChatWorkspace = {
  session: AgentSession;
  configRef: { current: ToolConfig };
  knownDocuments: Map<string, { title?: string; slug?: string }>;
  integrationSurface: IntegrationAgentSurface;
  /** Whose accounts its commands use; another person's turn needs a workspace of its own. */
  accounts: string;
  updatedAt: number;
};

const CHAT_TTL_MS = 1000 * 60 * 60;
const STEP_SNAPSHOT_INTERVAL_MS = 60_000;

/** Runs agent turns, apart from the server or beside it; returns what takes the server's messages. */
export function createAgentRuntime(options: {
  fetch: SafeFetch;
  fetchWorkersAI: ModelAccess["fetchWorkersAI"];
  fetchApi: FetchApi;
  pdf: PdfReader;
  /** Runs the scripts agents write. */
  runScript: RunScript;
  loadShell: LoadShell;
  post(message: AgentWorkerResponse): void;
}): (message: AgentWorkerRequest) => void {
  const { fetch, fetchWorkersAI, fetchApi, pdf, runScript, loadShell, post } = options;
  const chats = new Map<string, ChatWorkspace>();

  function dropIdleChats(now: number) {
    for (const [key, chat] of chats) {
      if (now - chat.updatedAt > CHAT_TTL_MS) {
        chat.session.dispose();
        chats.delete(key);
      }
    }
  }

  let nextCallId = 1;
  const hostCalls = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();

  function callHost<T>(call: AgentHostCall): Promise<T> {
    const callId = nextCallId++;
    return new Promise<T>((resolve, reject) => {
      hostCalls.set(callId, { resolve: resolve as (value: unknown) => void, reject });
      post({ type: "hostCall", callId, ...call });
    });
  }

  const host: Pick<AgentHost, "reserveAITokens" | "runIntegrationCommand"> = {
    async reserveAITokens(spaceId, inputTokens) {
      const reservationId = await callHost<number>({
        method: "reserveAITokens",
        args: [spaceId, inputTokens],
      });
      return (actualTokens) =>
        callHost<void>({ method: "settleAITokens", args: [reservationId, actualTokens] });
    },
    runIntegrationCommand(request) {
      return callHost({ method: "runIntegrationCommand", args: [request] });
    },
  };

  /** A chat keeps its workspace while the same person uses it with the same integrations. */
  async function openTurn(turnId: number, request: AgentTurnRequest) {
    const now = Date.now();
    dropIdleChats(now);
    const key = `${request.spaceId}:${request.documentId ?? ""}:${request.chatId}`;
    const accounts = JSON.stringify([
      request.userId ?? null,
      [...request.connectedProviders].sort(),
    ]);
    const cached = chats.get(key);
    const existing = cached?.accounts === accounts ? cached : undefined;
    if (cached && !existing) {
      cached.session.dispose();
      chats.delete(key);
    }
    const askApproval: AskApproval | null = request.canApprove
      ? (approval) => callHost({ method: "askApproval", args: [turnId, approval] })
      : null;
    const knownDocuments =
      existing?.knownDocuments ?? new Map<string, { title?: string; slug?: string }>();
    const config = {
      fetch,
      fetchApi,
      pdf,
      apiUrl: request.apiUrl,
      spaceId: request.spaceId,
      jobToken: request.jobToken,
      documentId: request.documentId,
      connectedProviders: request.connectedProviders,
      spaces: request.spaces,
      allowedTools: request.allowedTools,
      idAliases: request.idAliases,
      knownDocuments,
      onDocumentChange: (change) =>
        post({ type: "event", turnId, event: { type: "document_change", change } }),
    } satisfies ToolConfig;
    const integrationSurface = existing?.integrationSurface ?? request.integrationSurface;
    const provider =
      request.provider?.provider === "integration"
        ? {
            ...request.provider,
            accessToken: () =>
              callHost<string>({ method: "integrationAccessToken", args: [turnId] }),
          }
        : (request.provider ?? getAIProvider());
    const settings = {
      ...(await prepareVektorTurn({
        ...request,
        config,
        imageProvider: getImageProvider(provider),
        integrationInstructions: [
          ...integrationSurface.instructions,
          ...request.mcp.instructions,
        ],
        mcpTools: request.mcp.tools.map(({ ref, ...tool }) => ({
          ...tool,
          run: (args: Record<string, unknown>) =>
            callHost({ method: "callMcpTool", args: [turnId, ref, args] }),
        })),
        askApproval,
        subagents: {
          turn: undefined,
          threads: (call: SubagentCall) =>
            callHost({ method: "manageSubagents", args: [turnId, call] }),
          none: null,
        }[request.subagents],
      })),
      provider,
      fetch: providerFetch({ fetch, fetchWorkersAI }, provider),
      reserveTokens: (inputTokens: number) =>
        host.reserveAITokens(request.spaceId, inputTokens),
    };
    if (existing) {
      existing.configRef.current = config;
      existing.updatedAt = now;
      return { chat: existing, settings };
    }

    const configRef = { current: config };
    const agent = createAgent({
      ...settings,
      workspace: vektorWorkspace(configRef, {
        fetch,
        runScript,
        loadShell,
        host,
        userId: request.userId ?? null,
        integrationCommands: integrationSurface.commands,
      }),
    });
    const session = await agent.session({
      id: request.chatId,
      snapshot: request.shellSnapshot,
    });
    const chat = {
      session,
      configRef,
      knownDocuments,
      integrationSurface,
      accounts,
      updatedAt: now,
    };
    chats.set(key, chat);
    return { chat, settings };
  }

  const turnControllers = new Map<number, AbortController>();

  async function runTurn(turnId: number, request: AgentTurnRequest): Promise<void> {
    const controller = new AbortController();
    turnControllers.set(turnId, controller);
    let lastSnapshotAt = Date.now();
    try {
      const { chat, settings } = await openTurn(turnId, request);
      const { workspace } = chat.session;
      const result = await chat.session.prompt(request.messages, {
        ...settings,
        signal: controller.signal,
        onEvent: (event) => post({ type: "event", turnId, event }),
        onStep: async (messages) => {
          const due = Date.now() - lastSnapshotAt >= STEP_SNAPSHOT_INTERVAL_MS;
          if (due) lastSnapshotAt = Date.now();
          const shellSnapshot = due ? await workspace.takeSnapshot() : null;
          post({ type: "step", turnId, messages, shellSnapshot });
        },
      });
      chat.updatedAt = Date.now();
      const shellSnapshot = await workspace.takeSnapshot();
      post({ type: "done", turnId, result, shellSnapshot });
    } catch (error) {
      post({
        type: "failed",
        turnId,
        error: error instanceof Error ? error.message : String(error),
        aborted: error instanceof Error && error.name === "AbortError",
        messages: error instanceof AgentTurnError ? error.messages : null,
      });
    } finally {
      turnControllers.delete(turnId);
    }
  }

  return (message) => {
    if (message.type === "run") {
      void runTurn(message.turnId, message.request);
    } else if (message.type === "abort") {
      turnControllers.get(message.turnId)?.abort();
    } else {
      const call = hostCalls.get(message.callId);
      if (!call) throw new Error(`Unknown host call ${message.callId}`);
      hostCalls.delete(message.callId);
      if (message.ok) call.resolve(message.value);
      else call.reject(new Error(message.error));
    }
  };
}
