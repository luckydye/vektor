import { spaceRequest } from "#agent/toolkit/api.ts";
import { expectObject, expectString } from "#agent/toolkit/arguments.ts";
import type { VektorTool } from "#agent/toolkit/tool.ts";
import { awaitWorkflowRun } from "#agent/toolkit/workflowRuns.ts";

export const runWorkflow: VektorTool = {
  name: "run_workflow",
  description:
    "Run a workflow document and wait up to 50 seconds for it to settle. Returns {runId, status, error, logs, resultArtifact}; while status is still pending or running, call workflow_runs with the runId to keep waiting.",
  inputSchema: {
    type: "object",
    properties: {
      documentId: { type: "string", description: "Workflow document ID" },
      inputs: {
        type: "object",
        description: "Runtime inputs for the workflow script",
      },
      sourceExtensionId: {
        type: "string",
        description: "Extension that initiated the run",
      },
    },
    required: ["documentId"],
  },
  async run(args, config) {
    const { runId } = await spaceRequest<{ runId: string }>(config, "/workflows/runs", {
      method: "POST",
      body: {
        documentId: expectString(args, "documentId"),
        inputs: expectObject(args, "inputs", { optional: true }),
        sourceExtensionId: expectString(args, "sourceExtensionId", { optional: true }),
      },
    });
    return await awaitWorkflowRun(config, runId);
  },
};
