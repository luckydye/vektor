import type { AgentEvent } from "./events.ts";
import { callModel, type ReserveTokens } from "./model.ts";
import { builtInSteps, runSteps, type Step } from "./steps.ts";
import { createSubagentHub, type Mailbox } from "./subagents.ts";
import type { AgentTool } from "./tools.ts";
import { type AgentResult, AgentTurnError, Turn } from "./turn.ts";
import type { AgentFetch, AIProvider, ChatMessage } from "./types.ts";
import { Workspace, type WorkspaceOptions } from "./workspace/workspace.ts";

/** What can differ from one turn to the next. */
type TurnSettings = {
  provider: AIProvider;
  /** Reaches the provider. */
  fetch: AgentFetch;
  instructions: string;
  tools: AgentTool[];
  /** A note for the model after the last message; it becomes part of the conversation. */
  context?: string;
  reserveTokens?: ReserveTokens;
  /** Lets the model hand tasks to agents with the same tools, a fresh workspace and these instructions. */
  subagents?: { instructions: string; context?: string };
  /** Steps of the host, tried before the built-in ones. */
  steps?: Step[];
};

export type AgentOptions = TurnSettings & {
  workspace: WorkspaceOptions;
};

type TurnRun = {
  sessionId: string;
  workspace: Workspace;
  history: ChatMessage[];
  signal?: AbortSignal;
  mailbox?: Mailbox;
  onEvent?: (event: AgentEvent) => void | Promise<void>;
  onStep?: (messages: ChatMessage[]) => void | Promise<void>;
};

async function runTurn(options: AgentOptions, run: TurnRun): Promise<AgentResult> {
  const { provider, subagents, fetch, reserveTokens } = options;
  const hub = subagents
    ? createSubagentHub(async (task, { tools, ...subagent }) => {
        const workspace = await Workspace.open(options.workspace);
        try {
          const { content } = await runTurn(
            {
              ...options,
              ...subagents,
              context: subagents.context,
              tools: [...options.tools, ...tools],
              subagents: undefined,
            },
            {
              ...subagent,
              workspace,
              sessionId: run.sessionId,
              history: [{ role: "user", content: task }],
            },
          );
          return content;
        } finally {
          workspace.dispose();
        }
      })
    : undefined;

  const turn = new Turn({
    instructions: options.instructions,
    history: run.history,
    context: options.context,
    tools: [...options.tools, ...(hub?.tools ?? [])],
    callModel: (call) =>
      callModel({
        ...call,
        fetch,
        provider,
        reserveTokens,
        sessionId: run.sessionId,
      }),
    toolContext: { workspace: run.workspace, signal: run.signal },
    mailbox: run.mailbox ?? hub?.mailbox,
    onEvent: run.onEvent,
    onStep: run.onStep,
  });
  try {
    await runSteps(turn, [...(options.steps ?? []), ...builtInSteps]);
    return {
      content: turn.said.join(""),
      stopReason: turn.stopReason,
      messages: turn.added(),
    };
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") throw error;
    throw new AgentTurnError(
      error instanceof Error ? error.message : String(error),
      turn.added(),
      { cause: error },
    );
  } finally {
    turn.cancelStreams();
    hub?.cancelAll();
  }
}

export type AgentSession = {
  workspace: Workspace;
  /** Answers the conversation; `settings` replaces the agent's own for this turn. */
  prompt(
    messages: ChatMessage[],
    settings?: Partial<TurnSettings> & Pick<TurnRun, "signal" | "onEvent" | "onStep">,
  ): Promise<AgentResult>;
  dispose(): void;
};

export function createAgent(options: AgentOptions) {
  return {
    /** Opens a workspace that lasts over many turns, as it was when `snapshot` was taken. */
    async session({
      id = crypto.randomUUID(),
      snapshot,
    }: {
      id?: string;
      snapshot?: Uint8Array | null;
    } = {}): Promise<AgentSession> {
      const workspace = await Workspace.open(options.workspace, snapshot);
      return {
        workspace,
        prompt: (history, { signal, onEvent, onStep, ...settings } = {}) =>
          runTurn(
            { ...options, ...settings },
            { sessionId: id, workspace, history, signal, onEvent, onStep },
          ),
        dispose: () => workspace.dispose(),
      };
    },
  };
}
