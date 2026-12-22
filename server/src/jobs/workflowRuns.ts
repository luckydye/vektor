import { invoke } from "#core/client.ts";
import type { SpaceStore } from "#db/client/store.ts";
import { getExtension, getExtensionPackage } from "#extensions/store.ts";
import { appLogger } from "#observability/logger.ts";
import type { EngineJob } from "#platform/platform.ts";
import { sendSyncEvent } from "#realtime/events.ts";
import { realtimeTopics } from "#realtime/protocol.ts";
import { getLiveDocumentContent } from "#realtime/yjsRooms.ts";
import { extensionJob, type JobContext, vektorJob } from "./run.ts";
import type { WorkflowStepCache } from "./workflowStepCache.ts";

/** A run executing in this process; everything else about it is in the core. */
class LiveRun {
  readonly controller = new AbortController();
  readonly settled = Promise.withResolvers<void>();
  writes: Promise<void> = Promise.resolve();

  constructor(
    readonly store: SpaceStore,
    readonly runId: string,
    readonly documentId: string,
  ) {}

  /** Writes to the core one after the other, so none overtakes another. */
  write<T>(task: () => Promise<T>): Promise<T> {
    const written = this.writes.then(task);
    this.writes = written.then(
      () => {},
      (error) => {
        appLogger.warn("Workflow run write failed", { runId: this.runId, error });
      },
    );
    return written;
  }

  log(message: string, level: "info" | "error" = "info"): void {
    void this.write(() =>
      invoke(this.store, "runs.log", { runId: this.runId, message, level }),
    );
  }

  async status() {
    const run = await invoke(this.store, "runs.get", { runId: this.runId });
    if (!run) throw new Error(`Run not found: ${this.runId}`);
    return run.status;
  }

  async changed(): Promise<void> {
    const { runId, documentId } = this;
    const status = await this.status();
    const data = { kind: "workflow_run_changed", runId, documentId, status };
    sendSyncEvent(
      this.store.spaceId,
      { topic: realtimeTopics.workflowRuns, data },
      { topic: realtimeTopics.workflowRun(runId), data },
    );
  }
}

const liveRuns = new Map<string, LiveRun>();

export function liveRunCount(): number {
  return liveRuns.size;
}

export async function waitForRunSettled(runId: string, timeoutMs: number): Promise<void> {
  const run = liveRuns.get(runId);
  if (!run) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, timeoutMs);
  });
  await Promise.race([run.settled.promise, timeout]);
  clearTimeout(timer);
}

export async function cancelRun(store: SpaceStore, runId: string): Promise<void> {
  const run = liveRuns.get(runId);
  if (!run || run.store.spaceId !== store.spaceId) return;
  await run.write(async () => {
    const status = await run.status();
    if (status !== "pending" && status !== "running") return;
    await invoke(store, "runs.status", { runId, status: "cancelled" });
    run.controller.abort();
    await run.changed();
  });
}

interface WorkflowRunOptions {
  initiatedByUserId: string | null;
  sourceExtensionId?: string | null;
  runtimeInputs?: Record<string, unknown>;
  seedCache?: WorkflowStepCache;
  runner?: string;
}

export async function startWorkflowRun(
  store: SpaceStore,
  documentId: string,
  options: WorkflowRunOptions,
): Promise<string> {
  const doc = await invoke(store, "documents.get", { id: documentId });
  if (!doc) {
    throw new Error("Workflow document not found");
  }
  if (doc.type !== "workflow") {
    throw new Error("Document type must be 'workflow'");
  }

  const script = getLiveDocumentContent(
    store.spaceId,
    documentId,
    doc.type,
    (await invoke(store, "documents.content", { id: documentId })) ?? "",
  );
  if (!script?.trim()) {
    throw new Error("Workflow script is empty");
  }

  const runId = await invoke(
    store,
    "runs.create",
    {
      documentId,
      owner: doc.createdBy,
      sourceExtensionId: options.sourceExtensionId ?? null,
      runtimeInputs: options.runtimeInputs ?? {},
    },
    { userId: options.initiatedByUserId ?? undefined },
  );
  const run = new LiveRun(store, runId, documentId);
  liveRuns.set(runId, run);
  void execute(run, script, options)
    .catch((error) => appLogger.error("Workflow run failed to settle", { runId, error }))
    .finally(() => {
      liveRuns.delete(runId);
      run.settled.resolve();
    });
  return runId;
}

async function execute(
  run: LiveRun,
  script: string,
  options: WorkflowRunOptions,
): Promise<void> {
  const { store, runId } = run;
  const { signal } = run.controller;
  const inputs = options.runtimeInputs ?? {};
  const saveResumeState = (steps: WorkflowStepCache) =>
    run.write(() =>
      invoke(store, "runs.writeResumeState", { runId, state: { inputs, steps } }),
    );

  void run.write(async () => {
    await run.changed();
    await invoke(store, "runs.status", { runId, status: "running" });
    await run.changed();
  });
  void saveResumeState(options.seedCache ?? {});

  let touch = () => {};
  const context: JobContext = {
    spaceId: store.spaceId,
    initiatedByUserId: options.initiatedByUserId,
    attribution: { app: options.sourceExtensionId ?? "workflow" },
    runner: options.runner,
    signal,
    onLog(message) {
      run.log(message);
      touch();
    },
  };

  try {
    const running = store.platform.jobs.runWorkflow(
      vektorJob(store.platform, { script, jobId: `workflow:${runId}`, inputs }, context),
      {
        resume: options.seedCache ?? {},
        resolve: (extensionId, jobId, stepInputs) =>
          resolveStep(store, extensionId, jobId, stepInputs, context),
        signal,
      },
    );
    touch = running.touch;
    const { output, error, steps, droppedSteps } = await running.outcome;
    if (droppedSteps > 0) {
      run.log(
        `resume: ${droppedSteps} step result(s) exceeded the cache budget and will re-run on retry`,
      );
    }
    void saveResumeState(steps);
    if (error !== undefined) throw new Error(error);
    await run.write(() =>
      invoke(store, "runs.writeResult", { runId, output: output ?? {} }),
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    run.log(message, "error");
    void run.write(async () => {
      if (signal.aborted) return;
      await invoke(store, "runs.error", { runId, error: message });
      await invoke(store, "runs.status", { runId, status: "failed" });
    });
  }
  await run.write(async () => {
    await invoke(store, "runs.finalize", { runId });
    await run.changed();
  });
}

async function resolveStep(
  store: SpaceStore,
  extensionId: string,
  jobId: string,
  inputs: Record<string, unknown>,
  context: JobContext,
): Promise<EngineJob> {
  const extension = await getExtension(store, extensionId);
  if (!extension) throw new Error(`Extension not found: ${extensionId}`);

  const job = extension.manifest.jobs?.find((candidate) => candidate.id === jobId);
  if (!job) {
    const available = extension.manifest.jobs?.map((j) => j.id).join(", ") || "none";
    throw new Error(
      `Job "${jobId}" not found in extension "${extensionId}" (jobs: ${available})`,
    );
  }

  const zip = await getExtensionPackage(store, extensionId);
  if (!zip) throw new Error(`Extension package not found: ${extensionId}`);

  return extensionJob(
    store.platform,
    { package: zip, entry: job.entry, jobId, inputs },
    {
      ...context,
      onLog: (message) => context.onLog(`[${extensionId}/${jobId}] ${message}`),
    },
  );
}
