import {
  type AgentWorkerRequest,
  type AgentWorkerResponse,
  createAgentRuntime,
} from "#agent/runtime.ts";
import type { AgentProcess, Services, StartAgent } from "#services/services.ts";
import { every } from "#utils/every.ts";
import { currentCore, type RunningCore } from "./core.ts";

/** An object without requests is gone after about a minute; only an alarm counts as one. */
const KEEP_ALIVE_INTERVAL_MS = 30_000;

type AgentParts = Pick<Services, "fetch" | "fetchApi" | "pdf">;
type Receive = (message: AgentWorkerRequest) => void;

function openRuntime(
  core: RunningCore,
  { fetch, fetchApi, pdf }: AgentParts,
  onMessage: (message: AgentWorkerResponse) => void,
): Receive {
  let running = 0;
  let stopKeepAlive: (() => void) | undefined;
  const receive = createAgentRuntime({
    fetch,
    fetchApi,
    pdf,
    vm: null,
    post(message) {
      if (message.type === "done" || message.type === "failed") {
        running--;
        if (running === 0) stopKeepAlive?.();
      }
      onMessage(message);
    },
  });
  return (message) => {
    if (message.type === "run") {
      if (running === 0) {
        stopKeepAlive = every(KEEP_ALIVE_INTERVAL_MS, () => core.wakeAt(new Date()));
      }
      running++;
    }
    receive(message);
  };
}

/** Runs turns in the space's own object, each start of which begins with fresh workspaces. */
export function startObjectAgent(
  parts: AgentParts,
  { onMessage }: Parameters<StartAgent>[0],
): AgentProcess {
  const runtimes = new WeakMap<RunningCore, Receive>();
  return {
    post(message) {
      const core = currentCore();
      const receive = runtimes.get(core) ?? openRuntime(core, parts, onMessage);
      runtimes.set(core, receive);
      receive(message);
    },
    stop: () => {},
  };
}
