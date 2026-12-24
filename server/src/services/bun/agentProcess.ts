import type { AgentWorkerResponse } from "#agent/runtime.ts";
import { appLogger } from "#observability/logger.ts";
import type { StartAgent } from "#services/services.ts";

/** Keeps agent turns off the thread that answers requests. */
export const startAgentWorker: StartAgent = ({ onMessage, onExit }) => {
  const workerUrl = import.meta.url.includes("$bunfs")
    ? new URL("./src/services/bun/agentWorker.js", import.meta.url)
    : new URL("./agentWorker.ts", import.meta.url);
  const worker = new Worker(workerUrl, { type: "module" });
  worker.addEventListener("message", (event: MessageEvent<AgentWorkerResponse>) =>
    onMessage(event.data),
  );
  worker.addEventListener("error", (event) => {
    appLogger.error("Agent worker crashed", { message: event.message });
    onExit(`Agent worker crashed: ${event.message}`);
    worker.terminate();
  });
  worker.addEventListener("close", () => onExit("Agent worker exited"));
  // Only Bun's workers have it, and the types in use are the browser's.
  (worker as Worker & { unref(): void }).unref();
  return {
    post: (message) => worker.postMessage(message),
    stop: () => worker.terminate(),
  };
};
