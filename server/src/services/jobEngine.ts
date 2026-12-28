import { AsyncLocalStorage } from "node:async_hooks";
import type {
  HostRequest,
  JobSource,
  JobEngine as NativeEngine,
  RunControl,
  RunEvent,
} from "#native/exec/index.d.ts";
import type { EngineJob, JobEngine } from "#services/services.ts";

type Resolve = (
  extensionId: string,
  jobId: string,
  inputs: Record<string, unknown>,
) => Promise<EngineJob>;

/** Tells the jobs of one run apart, and holds what the engine may ask about each. */
class RunJobs {
  readonly jobs = new Map<string, { job: EngineJob; stopped: AbortController }>();

  constructor(readonly resolve?: Resolve) {}

  add(job: EngineJob): JobSource {
    const scope = String(this.jobs.size);
    this.jobs.set(scope, { job, stopped: new AbortController() });
    return {
      scope,
      script: job.script,
      inputs: job.inputs,
      timeoutMs: job.timeoutMs,
      callbackUrl: job.runner?.callbackUrl,
    };
  }

  get(scope: string) {
    const entry = this.jobs.get(scope);
    if (!entry) throw new Error(`The engine asked about an unknown job: ${scope}`);
    return entry;
  }

  async answer({ kind, scope, name, args }: HostRequest): Promise<unknown> {
    const { job, stopped } = this.get(scope);
    switch (kind) {
      case "call":
        return await job.host.call(name, args);
      case "publish":
        return await job.host.publish(args[0] as Record<string, unknown>);
      case "send":
        if (!job.runner) throw new Error("This job has no runner");
        return await job.runner.send(args[0] as Record<string, unknown>, stopped.signal);
      case "resolve": {
        if (!this.resolve) throw new Error("This run cannot start jobs");
        const [extensionId, jobId, inputs] = args as Parameters<Resolve>;
        return this.add(await this.resolve(extensionId, jobId, inputs));
      }
    }
  }

  released(scope: string, withResult: boolean): void {
    const { job, stopped } = this.get(scope);
    if (!withResult) stopped.abort(new Error("cancelled"));
    job.runner?.released();
  }
}

/** Runs jobs and workflows on the engine `load` gives, whichever way that was built. */
export function createJobEngine(load: () => Promise<NativeEngine>): JobEngine {
  async function start(
    run: RunJobs,
    begin: (
      engine: NativeEngine,
      ask: (request: HostRequest) => Promise<{ value: unknown } | { error: string }>,
      tell: (event: RunEvent) => void,
    ) => RunControl,
    signal?: AbortSignal,
    onStart?: (control: RunControl) => void,
  ): Promise<RunEvent> {
    const native = await load();
    return await new Promise((resolve) => {
      let cancel = () => {};
      const control = begin(
        native,
        // The engine calls back from its own tasks, which have lost the caller's async context.
        AsyncLocalStorage.bind(async (request: HostRequest) => {
          try {
            return { value: (await run.answer(request)) ?? null };
          } catch (error) {
            return { error: error instanceof Error ? error.message : String(error) };
          }
        }),
        AsyncLocalStorage.bind((event: RunEvent) => {
          if (event.type === "log") {
            run.get(event.scope).job.host.log(event.message ?? "");
          } else if (event.type === "released") {
            run.released(event.scope, event.withResult === true);
          } else {
            signal?.removeEventListener("abort", cancel);
            resolve(event);
          }
        }),
      );
      cancel = () => control.cancel();
      onStart?.(control);
      if (signal?.aborted) cancel();
      else signal?.addEventListener("abort", cancel, { once: true });
    });
  }

  function outputOf<T>(event: RunEvent): T {
    if (event.error !== undefined && event.error !== null) throw new Error(event.error);
    return event.output as T;
  }

  return {
    async run(job, signal) {
      const run = new RunJobs();
      const source = run.add(job);
      return outputOf(
        await start(run, (native, ask, tell) => native.run(source, ask, tell), signal),
      );
    },

    runWorkflow(job, { resume, resolve, signal }) {
      const run = new RunJobs(resolve);
      const source = run.add(job);
      let touch = () => {};
      const outcome = start(
        run,
        (native, ask, tell) => native.runWorkflow(source, resume, ask, tell),
        signal,
        (control) => {
          touch = () => control.touch();
        },
      ).then((event) => ({
        output: event.output as Record<string, unknown> | undefined,
        error: event.error ?? undefined,
        steps: event.steps as Record<string, Record<string, unknown>>,
        droppedSteps: event.droppedSteps ?? 0,
      }));
      return { outcome, touch: () => touch() };
    },

    async runRemote({ request, ...task }, signal) {
      const run = new RunJobs();
      const source = run.add({ ...task, script: "", inputs: request });
      return outputOf(
        await start(
          run,
          (native, ask, tell) => native.runRemote(source, ask, tell),
          signal,
        ),
      );
    },

    answer: async (runId, token, name, args) =>
      await (await load()).answer(runId, token, name, args),

    stats: async () => (await load()).stats(),
  };
}
