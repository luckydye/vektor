import { randomUUID } from "node:crypto";
import type { AcpUpdate } from "@vektorapp/agent/acp";
import type { ScreenInputEvent } from "#runners/nodes/protocol.ts";
import { nodeRegistry, type ScreenViewer } from "#runners/nodes/registry.ts";
import type { JobEngine, Services } from "#services/services.ts";
import type { AgentRequest, PromptResult } from "./contract.ts";
import { agentRunners, callbackOrigin, type Runner, runnerLink } from "./runners.ts";

const FINISHED_RETENTION_MS = 10 * 60_000;
const MAX_OUTPUT_CHARS = 200_000;
const CHAT_IDLE_MS = 30 * 60_000;
const TURN_TIMEOUT_MS = 15 * 60_000;

type AgentSessionStatus = "running" | "idle" | "done" | "failed" | "cancelled";

type Turn = {
  onUpdate(update: AcpUpdate): void;
  onScreen(sessionId: string): void;
};

type AgentSession = {
  id: string;
  spaceId: string;
  userId: string;
  runner: Runner;
  agent: string;
  jobToken: string;
  status: AgentSessionStatus;
  output: string;
  error?: string;
  screen: boolean;
  chat: string | null;
  environmentId: string | null;
  turn?: Turn;
  cancelTurn?: () => void;
  idleTimer?: ReturnType<typeof setTimeout>;
};

const sessions = new Map<string, AgentSession>();
const chats = new Map<string, string>();

type ChatScope = { spaceId: string; chatId: string };

const chatKey = (scope: ChatScope) => `${scope.spaceId}\0${scope.chatId}`;

const isOpen = (session: AgentSession) =>
  session.status === "running" || session.status === "idle";

function openOn(runner: Runner) {
  let count = 0;
  for (const session of sessions.values()) {
    if (session.runner.key === runner.key && isOpen(session)) count++;
  }
  return count;
}

const hasRoom = (runner: Runner) =>
  runner.maxSessions === undefined || openOn(runner) < runner.maxSessions;

nodeRegistry.watchScreens((sessionId, runnerKey) => {
  const session = sessions.get(sessionId);
  if (!session || session.runner.key !== runnerKey || !isOpen(session)) return;
  session.screen = true;
  session.turn?.onScreen(session.id);
});

async function open(
  services: Pick<Services, "authDb" | "fetch" | "identity">,
  request: {
    spaceId: string;
    userId: string;
    jobToken: string;
    runner?: string;
    agent?: string;
  },
  chat: { key: string; environmentId?: string } | null,
) {
  const runners = await agentRunners(services, request);
  const runner = request.runner
    ? runners.find((r) => r.name === request.runner)
    : runners.find(
        (r) =>
          hasRoom(r) && (!request.agent || r.description.agents.includes(request.agent)),
      );
  if (!runner) {
    throw new Error(
      request.runner
        ? `No runner or node "${request.runner}" is available.`
        : "No runner or node can run an agent for you. Start a node with `vektor node`.",
    );
  }
  const agent = request.agent ?? runner.description.agents[0];
  if (!runner.description.agents.includes(agent)) {
    throw new Error(
      `"${runner.name}" has no "${agent}" agent; it offers ${runner.description.agents.join(", ")}.`,
    );
  }
  if (!hasRoom(runner)) {
    throw new Error(
      `"${runner.name}" is running its maximum of ${runner.maxSessions} sessions.`,
    );
  }
  const session: AgentSession = {
    id: `as-${randomUUID()}`,
    spaceId: request.spaceId,
    userId: request.userId,
    runner,
    agent,
    jobToken: request.jobToken,
    status: "idle",
    output: "",
    screen: false,
    chat: chat?.key ?? null,
    environmentId: chat?.environmentId ?? null,
  };
  sessions.set(session.id, session);
  if (chat) chats.set(chat.key, session.id);
  return session;
}

function onUpdate(session: AgentSession, update: AcpUpdate) {
  if (session.turn) {
    session.turn.onUpdate(update);
    return;
  }
  if (
    update.sessionUpdate === "agent_message_chunk" &&
    update.content.type === "text" &&
    session.output.length < MAX_OUTPUT_CHARS
  ) {
    session.output += update.content.text;
  }
}

async function prompt(
  jobs: JobEngine,
  session: AgentSession,
  text: string,
): Promise<PromptResult> {
  session.status = "running";
  clearTimeout(session.idleTimer);
  const controller = new AbortController();
  session.cancelTurn = () => controller.abort();
  try {
    const result = await jobs.runRemote(
      {
        timeoutMs: TURN_TIMEOUT_MS,
        runner: runnerLink(session.spaceId, async () => session.runner),
        request: {
          kind: "agent",
          sessionId: session.id,
          environmentId: session.environmentId ?? undefined,
          agent: session.agent,
          prompt: text,
          mcp: {
            url: `${callbackOrigin()}/api/mcp`,
            headers: {
              "X-Space-Id": session.spaceId,
              "X-Job-Token": session.jobToken,
            },
          },
        } satisfies Omit<AgentRequest, "runId" | "host">,
        host: {
          call(name, args) {
            if (name !== "updates") {
              throw new Error(`"${name}" is not a call an agent turn makes`);
            }
            for (const update of Array.isArray(args[0]) ? args[0] : []) {
              if (typeof update === "object" && update !== null)
                onUpdate(session, update as AcpUpdate);
            }
          },
          log: () => {},
          publish: async (outputs) => outputs,
        },
      },
      controller.signal,
    );
    const { stopReason, error } = result as Partial<PromptResult>;
    if (stopReason === "end_turn" || stopReason === "cancelled") return { stopReason };
    return { stopReason: "error", error: String(error ?? "The agent failed.") };
  } catch (error) {
    if (controller.signal.aborted) return { stopReason: "cancelled" };
    return {
      stopReason: "error",
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    session.cancelTurn = undefined;
  }
}

function settle(session: AgentSession, status: AgentSessionStatus, output: string) {
  if (!isOpen(session)) return;
  session.status = status;
  if (status === "done") session.output = output;
  else session.error = output;
  clearTimeout(session.idleTimer);
  if (session.chat && chats.get(session.chat) === session.id) chats.delete(session.chat);
  session.cancelTurn?.();
  session.turn = undefined;
  void session.runner
    .send({ kind: "agent.close", sessionId: session.id })
    .catch(() => {});
  session.runner.screens?.closeAll(session.id);
  setTimeout(() => sessions.delete(session.id), FINISHED_RETENTION_MS).unref?.();
}

function endTurn(session: AgentSession, result: PromptResult) {
  if (!isOpen(session)) return;
  if (result.stopReason === "error") {
    settle(session, "failed", result.error ?? "The agent failed.");
    return;
  }
  session.turn = undefined;
  session.status = "idle";
  session.idleTimer = setTimeout(
    () => settle(session, "cancelled", "Closed after being idle."),
    CHAT_IDLE_MS,
  );
  session.idleTimer.unref?.();
}

function chatSession(scope: ChatScope) {
  return sessions.get(chats.get(chatKey(scope)) ?? "");
}

export async function promptChat(
  services: Pick<Services, "authDb" | "fetch" | "identity" | "jobs">,
  request: ChatScope & {
    userId: string;
    environmentId?: string;
    runner: string;
    agent: string;
    jobToken: string;
    text: string;
    preamble: string;
  } & Turn,
): Promise<{ fresh: boolean; result: Promise<PromptResult> }> {
  const existing = chatSession(request);
  const session =
    existing ??
    (await open(services, request, {
      key: chatKey(request),
      environmentId: request.environmentId,
    }));
  if (session.status !== "idle")
    throw new Error("A prompt is already running in this chat.");
  session.turn = { onUpdate: request.onUpdate, onScreen: request.onScreen };
  if (session.screen) request.onScreen(session.id);
  const text =
    existing || !request.preamble
      ? request.text
      : `${request.preamble}\n\n## New messages\n${request.text}`;
  const result = prompt(services.jobs, session, text);
  void result.then((ended) => endTurn(session, ended));
  return { fresh: !existing, result };
}

export function cancelChat(scope: ChatScope) {
  const session = chatSession(scope);
  if (session?.status === "running") session.cancelTurn?.();
}

export function closeChat(scope: ChatScope) {
  const session = chatSession(scope);
  if (session) settle(session, "cancelled", "The chat was closed.");
}

export function openAgentScreen(
  scope: { spaceId: string; userId: string; sessionId: string },
  viewer: ScreenViewer,
): { input(events: ScreenInputEvent[]): void; close(error?: string): void } {
  const session = sessions.get(scope.sessionId);
  if (
    !session ||
    session.spaceId !== scope.spaceId ||
    session.userId !== scope.userId ||
    !isOpen(session) ||
    !session.screen ||
    !session.runner.screens
  ) {
    throw new Error(`No screen for agent session "${scope.sessionId}".`);
  }
  return session.runner.screens.open(session.id, viewer);
}
