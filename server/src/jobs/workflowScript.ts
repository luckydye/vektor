import { invoke } from "#core/client.ts";
import { getExtension, getExtensionPackage } from "#extensions/store.ts";
import { appLogger } from "#observability/logger.ts";
import type { Platform } from "#platform/platform.ts";
import {
  appendRunLog,
  drainRunLogs,
  finalizeRun,
  getRun,
  setRunAbort,
  setRunError,
  setRunStatus,
  writeRunResult,
} from "./runStore.ts";
import { executeJob } from "./runtime/execute.ts";
import { runJob } from "./scheduler.ts";
import {
  createStepCacheWriter,
  stepCacheKey,
  type WorkflowStepCache,
} from "./workflowStepCache.ts";

export async function executeWorkflowScript(
  platform: Platform,
  spaceId: string,
  runId: string,
  code: string,
  options?: {
    runtimeInputs?: Record<string, unknown>;
    seedCache?: WorkflowStepCache;
    runner?: string;
  },
): Promise<void> {
  const run = getRun(runId);
  if (!run) throw new Error(`Run not found: ${runId}`);
  const attribution = { app: run.sourceExtensionId ?? "workflow" };

  setRunStatus(platform, runId, "running");
  const controller = new AbortController();
  setRunAbort(runId, () => controller.abort());

  const seedCache = options?.seedCache ?? {};
  const runtimeInputs = options?.runtimeInputs ?? {};
  const stepCache = createStepCacheWriter(seedCache);
  let touchWorkflowVm: (() => void) | undefined;

  const appendWorkflowLog = (message: string, level?: "info" | "error"): void => {
    appendRunLog(platform, runId, message, level);
    touchWorkflowVm?.();
  };

  const persistResumeState = async () => {
    const dropped = stepCache.droppedSteps();
    if (dropped > 0) {
      appendWorkflowLog(
        `resume: ${dropped} step result(s) exceeded the cache budget and will re-run on retry`,
      );
    }
    try {
      await invoke({ platform, spaceId }, "runs.writeResumeState", {
        runId,
        state: { inputs: runtimeInputs, steps: stepCache.snapshot() },
      });
    } catch (error) {
      appLogger.warn("Failed to persist workflow resume state", { runId, error });
    }
  };
  await persistResumeState();

  const runWorkflowJob = async (
    rawExtensionId: unknown,
    rawJobId: unknown,
    rawInputs: unknown,
  ): Promise<Record<string, unknown>> => {
    const extensionId = String(rawExtensionId ?? "");
    const workflowJobId = String(rawJobId ?? "");
    if (!extensionId || !workflowJobId) {
      throw new Error(
        "runJob(extensionId, jobId, inputs?) requires an extension and job id",
      );
    }
    const jobInputs =
      typeof rawInputs === "object" && rawInputs !== null && !Array.isArray(rawInputs)
        ? (rawInputs as Record<string, unknown>)
        : {};

    const cacheKey = stepCacheKey(extensionId, workflowJobId, jobInputs);

    const cached = seedCache[cacheKey];
    if (cached) {
      appendWorkflowLog(
        `[${extensionId}/${workflowJobId}] resume: replayed cached result (skipped)`,
      );
      return cached;
    }

    const extension = await getExtension({ platform, spaceId }, extensionId);
    if (!extension) throw new Error(`Extension not found: ${extensionId}`);

    const jobDef = extension.manifest.jobs?.find((j) => j.id === workflowJobId);
    if (!jobDef) {
      const available = extension.manifest.jobs?.map((j) => j.id).join(", ") || "none";
      throw new Error(
        `Job "${workflowJobId}" not found in extension "${extensionId}" (jobs: ${available})`,
      );
    }

    const zipBuffer = await getExtensionPackage({ platform, spaceId }, extensionId);
    if (!zipBuffer) throw new Error(`Extension package not found: ${extensionId}`);

    if (controller.signal.aborted) throw new Error("Workflow cancelled");

    const outputs = await runJob(
      platform,
      zipBuffer,
      jobDef.entry,
      jobInputs,
      spaceId,
      (message) => appendWorkflowLog(`[${extensionId}/${workflowJobId}] ${message}`),
      {
        signal: controller.signal,
        initiatedByUserId: run.initiatedByUserId,
        attribution,
        jobId: workflowJobId,
        runner: options?.runner,
      },
    );

    const unwrapped: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(outputs ?? {})) {
      const typed = value as { type?: string; url?: string; value?: unknown };
      if (typed.type === "file" || typed.type === "blob") unwrapped[key] = typed.url;
      else if (typed.type === "text") unwrapped[key] = typed.value;
      else unwrapped[key] = value;
    }

    stepCache.record(cacheKey, unwrapped);
    return unwrapped;
  };

  try {
    const execution = executeJob(code, {
      platform,
      spaceId,
      jobId: `workflow:${runId}`,
      initiatedByUserId: run.initiatedByUserId,
      attribution,
      inputs: runtimeInputs,
      runner: options?.runner,
      onLog: appendWorkflowLog,
      signal: controller.signal,
      extraCapabilities: { runJob: runWorkflowJob as never },
    });
    touchWorkflowVm = execution.touch;
    const output = await execution.result;

    await writeRunResult(platform, runId, output);
    await persistResumeState();
    await finalizeRun(platform, runId);
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    appendWorkflowLog(error, "error");
    await drainRunLogs(platform, runId);
    setRunError(platform, runId, error);
    setRunStatus(platform, runId, "failed");
    await persistResumeState();
    await finalizeRun(platform, runId);
  }
}
