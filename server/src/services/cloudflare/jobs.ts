import { env } from "cloudflare:workers";
import { AsyncLocalStorage } from "node:async_hooks";
import type { RunScript } from "@vektorapp/agent";
import { VEKTOR_JOB_GLOBALS } from "#jobs/globals.ts";
import { appLogger } from "#observability/logger.ts";
import type { JobRequest } from "#runners/contract.ts";
import { createJobEngine } from "#services/jobEngine.ts";
import type { EngineJob, JobEngine, RunnerLink } from "#services/services.ts";
import { attempt, unwrapAnswer } from "./answer.ts";
import { currentCore, type RunningCore } from "./core.ts";
import { stayAwake } from "./stayAwake.ts";
import { initSync, JobEngine as WasmEngine } from "./wasm/jobs.js";
import jobsModule from "./wasm/jobs_bg.wasm";

initSync({ module: jobsModule });

/** A fresh object, which stops what it runs when the signal fires. */
function jobObject(signal: AbortSignal) {
  signal.throwIfAborted();
  const object = env.JOBS.get(env.JOBS.newUniqueId());
  const stop = () => {
    object
      .stop(String(signal.reason?.message ?? signal.reason))
      .catch((error: unknown) => appLogger.error("A script did not stop", { error }));
  };
  signal.addEventListener("abort", stop, { once: true });
  return { object, ended: () => signal.removeEventListener("abort", stop) };
}

/** Sends a job to an object of its own instead of to a machine. */
function objectRunner(engine: JobEngine): RunnerLink {
  return {
    callbackUrl: "",
    async send(request, signal) {
      const { runId, host, script, inputs } = request as JobRequest;
      const { object, ended } = jobObject(signal);
      const ask = AsyncLocalStorage.bind((name: string, args: unknown[]) =>
        engine.answer(runId, host.token, name, args),
      );
      try {
        await object.runJob({ script, inputs }, ask);
      } finally {
        ended();
      }
    },
    released: () => {},
  };
}

function openEngine(core: RunningCore): JobEngine {
  const wasm = new WasmEngine({ maxConcurrentJobs: 5, globals: VEKTOR_JOB_GLOBALS });
  const engine = createJobEngine(async () => wasm);
  const placed = (job: EngineJob) => ({
    ...job,
    runner: job.runner ?? objectRunner(engine),
  });

  async function awake<T>(run: () => Promise<T>): Promise<T> {
    const rest = stayAwake(core);
    try {
      return await run();
    } finally {
      rest();
    }
  }

  return {
    ...engine,
    run: (job, signal) => awake(() => engine.run(placed(job), signal)),
    runWorkflow(job, options) {
      const { outcome, touch } = engine.runWorkflow(placed(job), {
        ...options,
        resolve: async (...step) => placed(await options.resolve(...step)),
      });
      return { outcome: awake(() => outcome), touch };
    },
    runRemote: (task, signal) => awake(() => engine.runRemote(task, signal)),
  };
}

const engines = new WeakMap<RunningCore, JobEngine>();

/** A space's runs end with its object, so each start of one has an engine of its own. */
function currentEngine(): JobEngine {
  const core = currentCore();
  const engine = engines.get(core) ?? openEngine(core);
  engines.set(core, engine);
  return engine;
}

export const objectJobs: JobEngine = {
  run: (...args) => currentEngine().run(...args),
  runWorkflow: (...args) => currentEngine().runWorkflow(...args),
  runRemote: (...args) => currentEngine().runRemote(...args),
  answer: (...args) => currentEngine().answer(...args),
  stats: () => currentEngine().stats(),
};

export const runObjectScript: RunScript = async (script, host, signal) => {
  const { object, ended } = jobObject(signal);
  try {
    const answer = await object.runScript(
      script,
      AsyncLocalStorage.bind((name: string, args: unknown[]) =>
        attempt(() => host.call(name, args)),
      ),
      AsyncLocalStorage.bind((line: string) => host.log(line)),
    );
    return unwrapAnswer(answer);
  } finally {
    ended();
  }
};
