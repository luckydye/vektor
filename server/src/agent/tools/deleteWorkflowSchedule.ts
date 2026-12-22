import { spaceRequest } from "#agent/toolkit/api.ts";
import { expectString } from "#agent/toolkit/arguments.ts";
import type { VektorTool } from "#agent/toolkit/tool.ts";

export const deleteWorkflowSchedule: VektorTool = {
  name: "delete_workflow_schedule",
  description: "Delete a workflow cron schedule. Run history is preserved.",
  inputSchema: {
    type: "object",
    properties: {
      scheduleId: { type: "string", description: "Schedule ID to delete" },
    },
    required: ["scheduleId"],
  },
  available: (config) => !config.jobToken,
  run: (args, config) =>
    spaceRequest(
      config,
      `/workflows/schedules/${encodeURIComponent(expectString(args, "scheduleId"))}`,
      { method: "DELETE" },
    ),
};
