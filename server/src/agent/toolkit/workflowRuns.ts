import { apiRequest, spaceRequest } from "#agent/toolkit/api.ts";
import type { ToolConfig } from "#agent/toolkit/config.ts";
import { readWorkflowRunLogLines } from "#utils/workflowRunLogs.ts";

export async function awaitWorkflowRun(config: ToolConfig, runId: string) {
  const run = await spaceRequest<{
    runId: string;
    createdAt: string;
    status: string;
    error: string | null;
    resultArtifact: unknown;
  }>(config, `/workflows/runs/${encodeURIComponent(runId)}`, { query: { wait: 50 } });
  const logs = await readWorkflowRunLogLines(
    (path) => apiRequest(config, path),
    config.spaceId,
    run,
  );
  return {
    runId,
    status: run.status,
    error: run.error,
    logs,
    resultArtifact: run.resultArtifact,
  };
}
