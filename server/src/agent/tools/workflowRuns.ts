import { spaceRequest } from "#agent/toolkit/api.ts";
import { expectNumber, expectString } from "#agent/toolkit/arguments.ts";
import type { VektorTool } from "#agent/toolkit/tool.ts";
import { awaitWorkflowRun } from "#agent/toolkit/workflowRuns.ts";

export const workflowRuns: VektorTool = {
  name: "workflow_runs",
  description:
    "Workflow run history, or one run once it settles. With runId it waits up to 50 seconds and returns " +
    "{runId, status, error, logs, resultArtifact}. Without, it lists a cursor-paginated page of recent runs.",
  inputSchema: {
    type: "object",
    properties: {
      runId: {
        type: "string",
        description: "Run to wait for. Omit to list recent runs.",
      },
      documentId: {
        type: "string",
        description: "Filter run history to this workflow document ID.",
      },
      sourceExtensionId: {
        type: "string",
        description: "Filter by source extension",
      },
      limit: {
        type: "integer",
        minimum: 1,
        maximum: 200,
        description: "Maximum runs to return (default 20, maximum 200)",
      },
      cursor: {
        type: "string",
        description: "Cursor returned by the previous page",
      },
    },
  },
  async run(args, config) {
    const runId = expectString(args, "runId", { optional: true });
    if (runId !== undefined) return await awaitWorkflowRun(config, runId);
    return await spaceRequest(config, "/workflows/runs", {
      query: {
        filterDocumentId: expectString(args, "documentId", { optional: true }),
        sourceExtensionId: expectString(args, "sourceExtensionId", { optional: true }),
        limit: expectNumber(args, "limit", { optional: true }),
        cursor: expectString(args, "cursor", { optional: true }),
      },
    });
  },
};
