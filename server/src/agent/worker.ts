/// <reference lib="webworker" />
import {
  type AgentResult,
  type AgentSession,
  AgentTurnError,
  type ChatMessage,
  createAgent,
  type InstanceAIProvider,
  type IntegrationAIProvider,
} from "@vektorapp/agent";
import type { AgentEvent } from "#agent/events.ts";
import type { AgentSpace, ToolConfig } from "#agent/toolkit/config.ts";
import type { ScreenContext } from "#agent/tools/readScreen.ts";
import { prepareVektorTurn } from "#agent/turn.ts";
import { vektorWorkspace } from "#agent/workspace.ts";
import { getAIProvider } from "#integrations/aiConfig.ts";
import { providerFetch } from "#integrations/providerFetch.ts";
import { createBunFetch } from "#platform/bun/fetch.ts";
import { nativePdfReader } from "#platform/bun/pdf.ts";
import type { AgentHost } from "./host.ts";
import type { IntegrationAgentSurface } from "./integrations.ts";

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
  | { method: "integrationAccessToken"; args: [turnId: number] };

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

const ctx = self as unknown as {
  onmessage: ((event: MessageEvent<AgentWorkerRequest>) => void) | null;
  postMessage: (message: AgentWorkerResponse) => void;
};

type ChatWorkspace = {
  session: AgentSession;
  configRef: { current: ToolConfig };
  integrationSurface: IntegrationAgentSurface;
  updatedAt: number;
};

const chats = new Map<string, ChatWorkspace>();
const CHAT_TTL_MS = 1000 * 60 * 60;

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
    ctx.postMessage({ type: "hostCall", callId, ...call });
  });
}

const workerFetch = createBunFetch();

const workerHost: AgentHost = {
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

/** A chat keeps its workspace while it is in use, and the integrations it was opened with. */
async function openTurn(turnId: number, request: AgentTurnRequest) {
  const now = Date.now();
  dropIdleChats(now);
  const key = `${request.spaceId}:${request.documentId ?? ""}:${request.chatId}`;
  const existing = chats.get(key);
  const config = {
    fetch: workerFetch,
    pdf: nativePdfReader,
    apiUrl: request.apiUrl,
    spaceId: request.spaceId,
    jobToken: request.jobToken,
    documentId: request.documentId,
    connectedProviders:
      existing?.configRef.current.connectedProviders ?? request.connectedProviders,
    spaces: request.spaces,
    allowedTools: request.allowedTools,
    idAliases: request.idAliases,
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
      provider,
      integrationInstructions: integrationSurface.instructions,
    })),
    provider,
    fetch: providerFetch(workerFetch, provider),
    reserveTokens: (inputTokens: number) =>
      workerHost.reserveAITokens(request.spaceId, inputTokens),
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
      fetch: workerFetch,
      host: workerHost,
      userId: request.userId ?? null,
      integrationCommands: integrationSurface.commands,
    }),
  });
  const session = await agent.session({
    id: request.chatId,
    snapshot: request.shellSnapshot,
  });
  const chat = { session, configRef, integrationSurface, updatedAt: now };
  chats.set(key, chat);
  return { chat, settings };
}

const turnControllers = new Map<number, AbortController>();

const STEP_SNAPSHOT_INTERVAL_MS = 60_000;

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
      onEvent: (event) => ctx.postMessage({ type: "event", turnId, event }),
      onStep: async (messages) => {
        const due = Date.now() - lastSnapshotAt >= STEP_SNAPSHOT_INTERVAL_MS;
        if (due) lastSnapshotAt = Date.now();
        const shellSnapshot = due ? await workspace.takeSnapshot() : null;
        ctx.postMessage({ type: "step", turnId, messages, shellSnapshot });
      },
    });
    chat.updatedAt = Date.now();
    const shellSnapshot = await workspace.takeSnapshot();
    ctx.postMessage({ type: "done", turnId, result, shellSnapshot });
  } catch (error) {
    ctx.postMessage({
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

ctx.onmessage = (event) => {
  const message = event.data;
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
