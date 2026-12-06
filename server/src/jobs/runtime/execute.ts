import { isIntegratedRunnerEnabled } from "#config";
import { persistOutputBlobs } from "#jobs/outputBlobs.ts";
import { runOnRunner } from "#runners/jobs.ts";
import { createCapabilities } from "./capabilities.ts";
import type { JobExecution, JobRunContext } from "./types.ts";

export function executeJob(code: string, context: JobRunContext): JobExecution {
  const { platform } = context;
  const onRunner = context.runner !== undefined || !isIntegratedRunnerEnabled();

  let declaredOutputs: Record<string, unknown> | undefined;

  const capabilities = createCapabilities(platform, {
    spaceId: context.spaceId,
    jobId: context.jobId,
    initiatedByUserId: context.initiatedByUserId,
    attribution: context.attribution,
    onLog: context.onLog,
    signal: context.signal,
    onRunner,
    extra: {
      output: (async (outputs: unknown) => {
        declaredOutputs = await persistOutputBlobs(
          platform,
          context.spaceId,
          typeof outputs === "object" && outputs !== null && !Array.isArray(outputs)
            ? (outputs as Record<string, unknown>)
            : {},
        );
        return null;
      }) as never,
      ...context.extraCapabilities,
    },
  });

  const job = {
    script: code,
    inputs: context.inputs,
    capabilities: capabilities.table,
    onLog: context.onLog,
    timeoutMs: context.timeoutMs,
    signal: context.signal,
  };
  const running = onRunner
    ? runOnRunner(
        platform,
        {
          spaceId: context.spaceId,
          userId: context.initiatedByUserId,
          runner: context.runner,
        },
        job,
      )
    : platform.jobVm.run(job);

  const result = (async () => {
    try {
      const returned = await running.result;
      return (
        declaredOutputs ??
        (await persistOutputBlobs(
          platform,
          context.spaceId,
          typeof returned === "object" && returned !== null && !Array.isArray(returned)
            ? (returned as Record<string, unknown>)
            : {},
        ))
      );
    } finally {
      await capabilities.dispose();
    }
  })();
  return { result, touch: running.touch };
}
