import { spaceRequest } from "#agent/toolkit/api.ts";
import { expectObject, expectString } from "#agent/toolkit/arguments.ts";
import type { VektorTool } from "#agent/toolkit/tool.ts";

export const runExtensionJob: VektorTool = {
  name: "run_extension_job",
  description:
    "Run one extension job directly and wait for its output; use list_extensions to find job ids and their declared inputs. " +
    "Long-running jobs block the turn until they finish.",
  inputSchema: {
    type: "object",
    properties: {
      extensionId: { type: "string", description: "Extension ID" },
      jobId: { type: "string", description: "Job ID" },
      inputs: {
        type: "object",
        description: "Inputs for the job (see list_extensions)",
      },
      node: {
        type: "string",
        description: "Runner or node name to run the job on",
      },
    },
    required: ["extensionId", "jobId"],
  },
  async run(args, config) {
    const { outputs, logs } = await spaceRequest<{
      outputs?: Record<string, unknown>;
      logs?: string[];
    }>(config, "/jobs/run", {
      method: "POST",
      body: {
        extensionId: expectString(args, "extensionId"),
        jobId: expectString(args, "jobId"),
        inputs: expectObject(args, "inputs", { optional: true }),
        node: expectString(args, "node", { optional: true }),
      },
    });
    return {
      outputs: Object.fromEntries(
        Object.entries(outputs ?? {}).map(([key, output]) => [key, outputValue(output)]),
      ),
      logs: logs ?? [],
    };
  },
};

function outputValue(output: unknown): unknown {
  const typed = output as { type?: string; url?: string; value?: unknown } | null;
  if (typed?.type === "file" || typed?.type === "blob") return typed.url;
  return typed?.type === "text" ? typed.value : output;
}
