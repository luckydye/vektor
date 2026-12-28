import { type AgentWorkerRequest, createAgentRuntime } from "#agent/runtime.ts";
import type { AgentProcess, Services, StartAgent } from "#services/services.ts";
import { currentCore, type RunningCore } from "./core.ts";
import { runObjectScript } from "./jobs.ts";
import { loadShell } from "./shell/index.ts";
import { stayAwake } from "./stayAwake.ts";

type AgentParts = Pick<Services, "fetch" | "fetchWorkersAI" | "fetchApi" | "pdf">;
type Events = Parameters<StartAgent>[0];
type Receive = (message: AgentWorkerRequest) => void;

function openRuntime(
  core: RunningCore,
  { fetch, fetchWorkersAI, fetchApi, pdf }: AgentParts,
  { onMessage }: Events,
): Receive {
  /** Ends the wakefulness each turn asks for. */
  const turns = new Map<number, () => void>();
  const receive = createAgentRuntime({
    fetch,
    fetchWorkersAI,
    fetchApi,
    pdf,
    runScript: runObjectScript,
    loadShell,
    post(message) {
      if (message.type === "done" || message.type === "failed") {
        turns.get(message.turnId)?.();
        turns.delete(message.turnId);
      }
      onMessage(message);
    },
  });
  return (message) => {
    if (message.type === "run") turns.set(message.turnId, stayAwake(core));
    receive(message);
  };
}

/** Runs turns in the space's own object, each start of which begins with fresh workspaces. */
export function startObjectAgent(parts: AgentParts, events: Events): AgentProcess {
  const runtimes = new WeakMap<RunningCore, Receive>();
  return {
    post(message) {
      const core = currentCore();
      const receive = runtimes.get(core) ?? openRuntime(core, parts, events);
      runtimes.set(core, receive);
      receive(message);
    },
    stop: () => {},
  };
}
