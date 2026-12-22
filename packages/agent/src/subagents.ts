import type { AgentTool } from "./tools.ts";

const PARENT = "parent";

/** Messages other agents of the turn sent to this one. */
export type Mailbox = { unread: string[]; read(): string[] };

type SubagentRun = (
  task: string,
  options: { signal: AbortSignal; mailbox: Mailbox; tools: AgentTool[] },
) => Promise<string>;

const MAX_RUNNING = 5;
const DEFAULT_WAIT_SECONDS = 300;
const MAX_WAIT_SECONDS = 600;

type SubagentState = {
  id: string;
  task: string;
  status: "running" | "done" | "failed" | "cancelled";
  output?: string;
  /** Whether a wait returned the outcome. */
  collected: boolean;
  controller: AbortController;
  settled: Promise<void>;
};

export function createSubagentHub(run: SubagentRun) {
  const subagents = new Map<string, SubagentState>();
  const createMailbox = (): Mailbox => {
    const unread: string[] = [];
    return { unread, read: () => unread.splice(0) };
  };
  const parent = createMailbox();
  const mailboxes = new Map<string, Mailbox>([[PARENT, parent]]);
  let wakeParent: (() => void) | undefined;
  const running = () => [...subagents.values()].filter((s) => s.status === "running");

  const report = (state: SubagentState) => ({
    id: state.id,
    task: state.task,
    status: state.status,
    ...(state.output === undefined
      ? {}
      : { [state.status === "done" ? "result" : "error"]: state.output }),
  });

  const find = (id: unknown) => {
    const state = typeof id === "string" ? subagents.get(id) : undefined;
    if (!state) throw new Error(`No sub-agent with id "${String(id)}".`);
    return state;
  };

  function send(from: string, to: unknown, message: unknown) {
    if (typeof message !== "string" || !message.trim()) {
      throw new Error('send_message requires a non-empty "message".');
    }
    if (typeof to !== "string" || to === from) {
      throw new Error(`"to" must be "${PARENT}" or a sub-agent id other than your own.`);
    }
    if (to !== PARENT && find(to).status !== "running") {
      throw new Error(`Sub-agent "${to}" is no longer running.`);
    }
    mailboxes.get(to)?.unread.push(`[from ${from}] ${message}`);
    if (to === PARENT) wakeParent?.();
    return `Sent to ${to}.`;
  }

  const sendMessageTool = (from: string): AgentTool => ({
    name: "send_message",
    description:
      `Send a message to another agent in this turn: "${PARENT}" or a sub-agent id. ` +
      "It arrives before the recipient's next step; the recipient may be busy, so do not expect an instant reply.",
    parameters: {
      type: "object",
      properties: { to: { type: "string" }, message: { type: "string" } },
      required: ["to", "message"],
    },
    run: ({ to, message }) => send(from, to, message),
  });

  function start(args: Record<string, unknown>) {
    const { task } = args;
    if (typeof task !== "string" || !task.trim()) {
      throw new Error('start_subagent requires a non-empty "task".');
    }
    if (running().length >= MAX_RUNNING) {
      throw new Error(
        `${MAX_RUNNING} sub-agents are already running; wait for or cancel one first.`,
      );
    }
    const controller = new AbortController();
    const state: SubagentState = {
      id: `sub-${subagents.size + 1}`,
      task,
      status: "running",
      collected: false,
      controller,
      settled: Promise.resolve(),
    };
    const mailbox = createMailbox();
    mailboxes.set(state.id, mailbox);
    subagents.set(state.id, state);
    const finish = (status: "done" | "failed", output: string) => {
      if (state.status !== "running") return;
      state.status = status;
      state.output = output;
    };
    state.settled = run(task, {
      signal: controller.signal,
      mailbox,
      tools: [sendMessageTool(state.id)],
    }).then(
      (output) => finish("done", output || "(no output)"),
      (error) => finish("failed", error instanceof Error ? error.message : String(error)),
    );
    return { id: state.id, status: state.status };
  }

  async function wait(ids: unknown, timeoutSeconds: unknown, signal?: AbortSignal) {
    const targets = Array.isArray(ids)
      ? ids.map(find)
      : [...subagents.values()].filter((state) => !state.collected);
    const seconds = Math.min(
      typeof timeoutSeconds === "number" && timeoutSeconds > 0
        ? timeoutSeconds
        : DEFAULT_WAIT_SECONDS,
      MAX_WAIT_SECONDS,
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (!parent.unread.length && !signal?.aborted) {
      await Promise.race([
        Promise.all(targets.map((s) => s.settled)),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, seconds * 1000);
        }),
        new Promise<void>((resolve) => {
          wakeParent = resolve;
          signal?.addEventListener("abort", () => resolve(), { once: true });
        }),
      ]);
    }
    clearTimeout(timer);
    wakeParent = undefined;
    for (const state of targets) state.collected = state.status !== "running";
    return { agents: targets.map(report), messages: parent.read() };
  }

  function cancel(id: unknown) {
    const state = find(id);
    if (state.status === "running") {
      state.status = "cancelled";
      state.output = "Cancelled.";
      state.controller.abort();
    }
    return report(state);
  }

  const tools: AgentTool[] = [
    {
      name: "start_subagent",
      description:
        "Start a sub-agent on a self-contained task and return its id at once; it works in the background. " +
        "It has the same tools but a fresh context and none of this conversation, so the task must carry everything it needs. " +
        `Start several to work in parallel (at most ${MAX_RUNNING} running at a time), then collect them with wait_subagents. ` +
        "Sub-agents cannot start sub-agents.",
      parameters: {
        type: "object",
        properties: {
          task: {
            type: "string",
            description: "Complete instructions for the sub-agent.",
          },
        },
        required: ["task"],
      },
      run: start,
    },
    {
      name: "list_subagents",
      description: "List the sub-agents started this turn with their status.",
      parameters: { type: "object", properties: {}, required: [] },
      run: () => [...subagents.values()].map(report),
    },
    {
      name: "wait_subagents",
      description:
        "Wait until the given sub-agents (default: all you have no result of yet) finish, one of them messages you, or the timeout passes. " +
        "Returns each one's status and, once finished, its final answer or error, plus any messages sent to you.",
      parameters: {
        type: "object",
        properties: {
          ids: { type: "array", items: { type: "string" } },
          timeout_seconds: {
            type: "number",
            description: `Default ${DEFAULT_WAIT_SECONDS}, at most ${MAX_WAIT_SECONDS}.`,
          },
        },
        required: [],
      },
      run: (args, { signal }) => wait(args.ids, args.timeout_seconds, signal),
    },
    {
      name: "cancel_subagent",
      description: "Stop a running sub-agent.",
      parameters: {
        type: "object",
        properties: { id: { type: "string" } },
        required: ["id"],
      },
      run: (args) => cancel(args.id),
    },
    sendMessageTool(PARENT),
  ];

  return {
    tools,
    mailbox: parent,
    cancelAll() {
      for (const state of running()) cancel(state.id);
    },
  };
}
