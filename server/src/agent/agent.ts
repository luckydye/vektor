import {
  type AgentResult,
  AgentTurnError,
  type AgentEvent as AgentTurnEvent,
  type AIProvider,
  type ChatMessage,
  type SettleTokens,
} from "@vektorapp/agent";
import type { AgentSpace } from "#agent/toolkit/config.ts";
import type { ConnectOffer } from "#agent/tools/connectIntegration.ts";
import type { ScreenContext } from "#agent/tools/readScreen.ts";
import type { RunnerAgent } from "#agent/tools/runRunnerAgent.ts";
import { reserveAITokens } from "#ai/usage.ts";
import {
  type ApprovalDecision,
  type ApprovalRequest,
  describeDecision,
  requestApproval,
} from "#chat/approvals.ts";
import { invoke } from "#core/client.ts";
import { getExtensionPackage, listExtensions } from "#extensions/store.ts";
import { type McpToolRef, mcpSurface, runMcpTool } from "#integrations/mcp/servers.ts";
import { runJob } from "#jobs/run.ts";
import { appLogger } from "#observability/logger.ts";
import type { Services } from "#services/services.ts";
import { spacePreferenceKeys } from "#utils/spacePreferences.ts";
import type {
  AgentHostCall,
  AgentWorkerProvider,
  AgentWorkerRequest,
  AgentWorkerResponse,
} from "./worker.ts";

/** `screen` comes from agents on a runner that work on a remote desktop. */
export type AgentEvent =
  | AgentTurnEvent
  | ScreenEvent
  | ThreadEvent
  | ApprovalRequest
  | ApprovalDecision;

export type ScreenEvent = {
  type: "screen";
  sessionId: string;
  runner: string;
  task: string;
};

/** The bot handed a task to its runner agent, whose work shows in this thread. */
export type ThreadEvent = { type: "thread"; sessionId: string; title: string };

export async function runAgentInWorker(
  services: Services,
  options: {
    chatId: string;
    messages: ChatMessage[];
    apiUrl: string;
    spaceId: string;
    documentId?: string;
    skipDocumentContext?: boolean;
    connectedProviders: string[];
    connectOffers: ConnectOffer[];
    /** Somebody sees the conversation while it runs, and can approve things. */
    canApprove: boolean;
    userProfile?: string;
    timeZone?: string;
    sessionSections?: string;
    userId?: string | null;
    provider?: AIProvider;
    jobToken: string;
    spaces?: AgentSpace[];
    shellSnapshot?: Uint8Array | null;
    allowedTools?: readonly string[];
    idAliases?: Record<string, string>;
    screen?: ScreenContext;
    voiceTurn?: boolean;
    voiceContext?: string;
    /** Set where a runner has an agent that the bot can hand tasks to. */
    runnerAgent?: RunnerAgent;
    signal?: AbortSignal;
    onEvent?: (event: AgentEvent) => void | Promise<void>;
    onStep?: (step: AgentStep) => void;
  },
): Promise<AgentTurnResult> {
  const { signal, onEvent, onStep, provider, runnerAgent, ...request } = options;
  const caller = {
    spaceId: options.spaceId,
    userId: options.userId ?? null,
    connected: options.connectedProviders,
  };
  const [integrationSurface, mcp, spaceSystemPrompt] = await Promise.all([
    getIntegrationAgentSurface(options.spaceId, options.connectedProviders),
    mcpSurface(services.fetch, caller),
    invoke(options.spaceId, "preferences.get", {
      key: spacePreferenceKeys.aiSystemPrompt,
    }).then((value) => value?.trim() || undefined),
  ]);
  signal?.throwIfAborted();

  const turnId = nextTurnId++;
  const target = getWorker(services);
  const abort = () => target.postMessage({ type: "abort", turnId });
  signal?.addEventListener("abort", abort, { once: true });
  try {
    return await new Promise<AgentTurnResult>((resolve, reject) => {
      turns.set(turnId, {
        resolve,
        reject,
        onEvent,
        onStep,
        provider,
        signal,
        chatId: options.chatId,
        caller,
        runnerAgent,
      });
      const message: AgentWorkerRequest = {
        type: "run",
        turnId,
        request: {
          ...request,
          integrationSurface,
          mcp,
          spaceSystemPrompt,
          provider: toWorkerProvider(provider),
          hasRunnerAgent: !!runnerAgent,
        },
      };
      target.postMessage(message);
    });
  } finally {
    signal?.removeEventListener("abort", abort);
  }
}

/** `shellSnapshot` is null while the workspace is as it was last time. */
type AgentStep = { messages: ChatMessage[]; shellSnapshot: Uint8Array | null };
type AgentTurnResult = AgentResult & { shellSnapshot: Uint8Array | null };

type PendingTurn = {
  resolve: (result: AgentTurnResult) => void;
  reject: (error: Error) => void;
  onEvent?: (event: AgentEvent) => void | Promise<void>;
  onStep?: (step: AgentStep) => void;
  provider?: AIProvider;
  signal?: AbortSignal;
  chatId: string;
  caller: { spaceId: string; userId: string | null; connected: string[] };
  runnerAgent?: RunnerAgent;
};

const workers = new WeakMap<Services, Worker>();
let nextTurnId = 1;
let nextReservationId = 1;
const turns = new Map<number, PendingTurn>();
const reservations = new Map<number, SettleTokens>();

function getWorker(services: Services): Worker {
  const existing = workers.get(services);
  if (existing) return existing;
  const host = createAgentHost(services);
  const workerUrl = import.meta.url.includes("$bunfs")
    ? new URL("./src/agent/worker.js", import.meta.url)
    : new URL("./worker.ts", import.meta.url);
  const spawned = new Worker(workerUrl, { type: "module" });
  spawned.addEventListener("message", (event: MessageEvent<AgentWorkerResponse>) =>
    handleWorkerMessage(host, spawned, event.data),
  );
  const fail = (reason: string) => {
    if (workers.get(services) !== spawned) return;
    workers.delete(services);
    spawned.terminate();
    reservations.clear();
    for (const [turnId, turn] of turns) {
      turns.delete(turnId);
      turn.reject(new Error(reason));
    }
  };
  spawned.addEventListener("error", (event) => {
    appLogger.error("Agent worker crashed", { message: event.message });
    fail(`Agent worker crashed: ${event.message}`);
  });
  spawned.addEventListener("close", () => fail("Agent worker exited"));
  // The DOM's `Worker` type shadows Bun's, which has `unref`.
  (spawned as Worker & Pick<Bun.Worker, "unref">).unref();
  workers.set(services, spawned);
  return spawned;
}

export function stopAgentWorker(services: Services): void {
  workers.get(services)?.terminate();
  workers.delete(services);
}

function handleWorkerMessage(
  host: AgentHost,
  source: Worker,
  message: AgentWorkerResponse,
): void {
  if (message.type === "hostCall") {
    void answerHostCall(host, source, message);
    return;
  }

  const turn = turns.get(message.turnId);
  if (!turn) throw new Error(`Agent worker reported unknown turn ${message.turnId}`);

  if (message.type === "event") {
    void turn.onEvent?.(message.event);
  } else if (message.type === "step") {
    turn.onStep?.({ messages: message.messages, shellSnapshot: message.shellSnapshot });
  } else if (message.type === "done") {
    turns.delete(message.turnId);
    turn.resolve({ ...message.result, shellSnapshot: message.shellSnapshot });
  } else {
    turns.delete(message.turnId);
    if (message.aborted) {
      const error = new Error(message.error);
      error.name = "AbortError";
      turn.reject(error);
    } else if (message.messages) {
      turn.reject(new AgentTurnError(message.error, message.messages));
    } else {
      turn.reject(new Error(message.error));
    }
  }
}

async function answerHostCall(
  host: AgentHost,
  source: Worker,
  message: { callId: number } & AgentHostCall,
): Promise<void> {
  const request: AgentWorkerRequest = await callHost(host, message).then(
    (value) => ({ type: "hostResult", callId: message.callId, ok: true, value }),
    (error: unknown) => ({
      type: "hostResult",
      callId: message.callId,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    }),
  );
  source.postMessage(request);
}

function runningTurn(turnId: number): PendingTurn {
  const turn = turns.get(turnId);
  if (!turn) throw new Error(`Turn ${turnId} is over`);
  return turn;
}

async function callHost(host: AgentHost, call: AgentHostCall): Promise<unknown> {
  switch (call.method) {
    case "reserveAITokens": {
      const settle = await host.reserveAITokens(...call.args);
      const reservationId = nextReservationId++;
      reservations.set(reservationId, settle);
      return reservationId;
    }
    case "settleAITokens": {
      const [reservationId, actualTokens] = call.args;
      const settle = reservations.get(reservationId);
      if (!settle) throw new Error(`Unknown token reservation ${reservationId}`);
      reservations.delete(reservationId);
      await settle(actualTokens);
      return null;
    }
    case "runIntegrationCommand":
      return host.runIntegrationCommand(...call.args);
    case "callMcpTool": {
      const [turnId, ref, args] = call.args;
      return host.callMcpTool(runningTurn(turnId), ref, args);
    }
    case "askApproval": {
      const [turnId, request] = call.args;
      const { caller, chatId, signal, onEvent } = runningTurn(turnId);
      const decision = await requestApproval(
        { spaceId: caller.spaceId, sessionId: chatId },
        request,
        signal,
        (event) => void onEvent?.(event),
      );
      return describeDecision(decision);
    }
    case "runRunnerAgent": {
      const [turnId, task] = call.args;
      const { runnerAgent } = runningTurn(turnId);
      if (!runnerAgent) throw new Error(`Turn ${turnId} has no runner agent`);
      return runnerAgent(task);
    }
    case "integrationAccessToken": {
      const provider = turns.get(call.args[0])?.provider;
      if (provider?.provider !== "integration") {
        throw new Error(`Turn ${call.args[0]} has no integration provider`);
      }
      return provider.accessToken();
    }
  }
}

function toWorkerProvider(provider?: AIProvider): AgentWorkerProvider | undefined {
  if (provider?.provider !== "integration") return provider;
  const { accessToken: _accessToken, ...data } = provider;
  return data;
}

/** What the agent worker asks the server's main thread to do. */
export interface AgentHost {
  callMcpTool(
    turn: Pick<PendingTurn, "caller" | "signal">,
    ref: McpToolRef,
    args: Record<string, unknown>,
  ): Promise<string>;
  reserveAITokens(spaceId: string, inputTokens: number): Promise<SettleTokens>;
  runIntegrationCommand(request: {
    command: IntegrationAgentCommand;
    spaceId: string;
    userId: string | null;
    args: string[];
  }): Promise<{ stdout: string; stderr: string; exitCode: number }>;
}

function textOutput(outputs: Record<string, unknown>, key: string): string {
  const value = outputs[key];
  if (typeof value === "string") return value;
  if (value && typeof value === "object" && "value" in value) {
    return String((value as { value: unknown }).value ?? "");
  }
  return "";
}

export function createAgentHost(
  services: Pick<Services, "fetch" | "imageTransformer" | "jobs">,
): AgentHost {
  return {
    callMcpTool({ caller, signal }, ref, args) {
      return runMcpTool(services.fetch, caller, ref, args, signal);
    },

    async reserveAITokens(spaceId, inputTokens) {
      return reserveAITokens(spaceId, inputTokens);
    },

    async runIntegrationCommand({ command, spaceId, userId, args }) {
      const zipBuffer = await getExtensionPackage(spaceId, command.extensionId);
      if (!zipBuffer) {
        return {
          stdout: "",
          stderr: `${command.name}: extension package not found\n`,
          exitCode: 127,
        };
      }

      try {
        const outputs = await runJob(
          services,
          {
            package: zipBuffer,
            entry: command.entry,
            jobId: command.jobId,
            inputs: { args, provider: command.providerId },
          },
          {
            spaceId,
            initiatedByUserId: userId,
            attribution: { app: "agent" },
            onLog: () => {},
          },
        );

        const exitCodeRaw = textOutput(outputs, "exitCode");
        return {
          stdout: textOutput(outputs, "stdout"),
          stderr: textOutput(outputs, "stderr"),
          exitCode: Number(exitCodeRaw) || 0,
        };
      } catch (error) {
        return {
          stdout: "",
          stderr: `${command.name}: ${error instanceof Error ? error.message : String(error)}\n`,
          exitCode: 1,
        };
      }
    },
  };
}

export interface IntegrationAgentCommand {
  extensionId: string;
  providerId: string;
  name: string;
  jobId: string;
  entry: string;
}

export interface IntegrationAgentSurface {
  instructions: string[];
  commands: IntegrationAgentCommand[];
}

export async function getIntegrationAgentSurface(
  spaceId: string,
  connectedProviders: string[],
): Promise<IntegrationAgentSurface> {
  if (connectedProviders.length === 0) return { instructions: [], commands: [] };

  const extensions = await listExtensions(spaceId);
  const surface: IntegrationAgentSurface = { instructions: [], commands: [] };
  const claimed = new Set<string>();

  for (const extension of extensions) {
    for (const integration of extension.manifest.integrations ?? []) {
      if (!connectedProviders.includes(integration.id) || claimed.has(integration.id)) {
        continue;
      }
      claimed.add(integration.id);

      const agent = integration.agent;
      if (agent?.instructions) surface.instructions.push(agent.instructions);

      const entry = extension.manifest.jobs?.find(
        (job) => job.id === agent?.command?.jobId,
      )?.entry;
      if (agent?.command && entry) {
        surface.commands.push({
          extensionId: extension.id,
          providerId: integration.id,
          name: agent.command.name,
          jobId: agent.command.jobId,
          entry,
        });
      }
    }
  }

  return surface;
}
