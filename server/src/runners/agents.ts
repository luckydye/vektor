import { randomUUID } from "node:crypto";
import type { AcpUpdate } from "@vektorapp/agent/acp";
import type { ScreenInputEvent } from "#runners/nodes/protocol.ts";
import { nodeRegistry, type ScreenViewer } from "#runners/nodes/registry.ts";
import type { JobEngine, Services } from "#services/services.ts";
import type { AgentRequest, PromptResult } from "./contract.ts";
import {
  agentRunners,
  callbackOrigin,
  type Runner,
  runnerLink,
  runnerName,
} from "./runners.ts";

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
  /** It knows nothing of the chat yet. */
  isNew: boolean;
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
/** Chats with a task under way, from before their session is open, so that none opens two. */
const prompting = new Set<string>();

type ChatScope = { spaceId: string; chatId: string };

/** What an agent works with, the same for each turn of a chat. */
export type AgentScope = {
  spaceId: string;
  userId: string;
  /** The owner of a private bot, whose own nodes it may use. */
  privateTo: string | null;
  environmentId?: string;
  jobToken: string;
};

type AgentRequestOptions = AgentScope & {
  chatId: string;
  runnerKey: string;
  signal: AbortSignal;
};

type ChatAgent = {
  runner: string;
  agent: string;
  /** It knows nothing of the chat yet. */
  isNew: boolean;
  prompt(text: string, turn: Turn): Promise<PromptResult>;
};

const chatKey = (scope: ChatScope) => `${scope.spaceId}\0${scope.chatId}`;

const isOpen = (session: AgentSession) =>
  session.status === "running" || session.status === "idle";

const openOn = (runnerKey: string) =>
  [...sessions.values()].filter(
    (session) => session.runner.key === runnerKey && isOpen(session),
  );

nodeRegistry.openSessions = (runnerKey) => openOn(runnerKey).map(({ id }) => id);

/** Has answered and only waits for more, so it can go: a next one is given the whole chat. */
const isSpare = (session: AgentSession) => session.status === "idle" && !session.isNew;

const busyOn = (runner: Runner) =>
  openOn(runner.key).filter((session) => !isSpare(session)).length;

const hasRoom = (runner: Runner) =>
  runner.maxSessions === undefined || busyOn(runner) < runner.maxSessions;

nodeRegistry.watchScreens((sessionId, runnerKey) => {
  const session = sessions.get(sessionId);
  if (!session || session.runner.key !== runnerKey || !isOpen(session)) return;
  session.screen = true;
  session.turn?.onScreen(session.id);
});

/** Takes the place of a spare one if the runner is full. */
function open(runner: Runner, scope: AgentScope): AgentSession {
  const others = openOn(runner.key);
  if (runner.maxSessions !== undefined && others.length >= runner.maxSessions) {
    const spare = others.find(isSpare);
    if (!spare) throw new Error(`"${runner.name}" is at its maximum of agent sessions.`);
    settle(spare, "cancelled", "Another chat needed its place.");
  }
  const session: AgentSession = {
    id: `as-${randomUUID()}`,
    spaceId: scope.spaceId,
    userId: scope.userId,
    runner,
    agent: runner.description.agents[0],
    jobToken: scope.jobToken,
    status: "idle",
    isNew: true,
    output: "",
    screen: false,
    chat: null,
    environmentId: scope.environmentId ?? null,
  };
  sessions.set(session.id, session);
  closeWhenIdle(session);
  return session;
}

function attach(session: AgentSession, scope: ChatScope) {
  session.chat = chatKey(scope);
  chats.set(session.chat, session.id);
}

/**
 * Opens an agent for the chat that `create` makes, on the least busy runner, so that work spreads
 * over the pool. The chat keeps that runner.
 */
export async function openChatAgent<T extends { id: string }>(
  safeFetch: Services["fetch"],
  scope: AgentScope,
  create: (runnerKey: string) => Promise<T>,
): Promise<T> {
  const runners = await agentRunners(safeFetch, scope);
  if (runners.length === 0) {
    throw new Error("No runner or shared node of this space can run an agent.");
  }
  const [runner] = runners
    .filter(hasRoom)
    .sort((a, b) => busyOn(a) - busyOn(b) || openOn(a.key).length - openOn(b.key).length);
  if (!runner) throw new Error("Every runner is at its maximum of agent sessions.");
  // Before the chat exists, so that one started meanwhile already counts it.
  const session = open(runner, scope);
  try {
    const chat = await create(runner.key);
    attach(session, { spaceId: scope.spaceId, chatId: chat.id });
    return chat;
  } catch (error) {
    settle(session, "failed", "Its chat could not be created.");
    throw error;
  }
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
  cancelled: AbortSignal,
): Promise<PromptResult> {
  session.status = "running";
  session.isNew = false;
  clearTimeout(session.idleTimer);
  const controller = new AbortController();
  session.cancelTurn = () => controller.abort();
  const signal = AbortSignal.any([cancelled, controller.signal]);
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
      signal,
    );
    const { stopReason, error } = result as Partial<PromptResult>;
    if (stopReason === "end_turn" || stopReason === "cancelled") return { stopReason };
    return { stopReason: "error", error: String(error ?? "The agent failed.") };
  } catch (error) {
    if (signal.aborted) return { stopReason: "cancelled" };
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

function closeWhenIdle(session: AgentSession) {
  session.idleTimer = setTimeout(
    () => settle(session, "cancelled", "Closed after being idle."),
    CHAT_IDLE_MS,
  );
  session.idleTimer.unref?.();
}

function endTurn(session: AgentSession, result: PromptResult) {
  if (!isOpen(session)) return;
  if (result.stopReason === "error") {
    settle(session, "failed", result.error ?? "The agent failed.");
    return;
  }
  session.turn = undefined;
  session.status = "idle";
  closeWhenIdle(session);
}

function chatSession(scope: ChatScope) {
  return sessions.get(chats.get(chatKey(scope)) ?? "");
}

/**
 * Lends `work` the agent that answers a chat on a runner, one caller at a time. Its session, and what it
 * remembers, outlasts the turn.
 */
export async function withChatAgent<T>(
  services: Pick<Services, "fetch" | "jobs">,
  request: AgentRequestOptions,
  work: (agent: ChatAgent) => Promise<T>,
): Promise<T> {
  const key = chatKey(request);
  if (prompting.has(key)) {
    throw new Error("The agent on the runner is still answering this chat.");
  }
  prompting.add(key);
  try {
    const runners = await agentRunners(services.fetch, request);
    request.signal.throwIfAborted();
    const runner = runners.find(({ key }) => key === request.runnerKey);
    const current = chatSession(request);
    if (!runner) {
      if (current) settle(current, "cancelled", "The runner is gone.");
      throw new Error(
        `This subagent works on "${runnerName(request.runnerKey)}", which is offline, was removed ` +
          "or can no longer be used here. Bring it back, or start a new subagent.",
      );
    }
    const session = current ?? open(runner, request);
    attach(session, request);
    session.runner = runner;
    return await work({
      runner: session.runner.name,
      agent: session.agent,
      isNew: session.isNew,
      async prompt(text, turn) {
        if (!isOpen(session))
          throw new Error("The session of the agent on the runner was closed.");
        session.turn = turn;
        if (session.screen) turn.onScreen(session.id);
        const result = await prompt(services.jobs, session, text, request.signal);
        endTurn(session, result);
        return result;
      },
    });
  } finally {
    prompting.delete(key);
  }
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
