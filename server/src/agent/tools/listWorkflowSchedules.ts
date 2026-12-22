import { spaceRequest } from "#agent/toolkit/api.ts";
import type { VektorTool } from "#agent/toolkit/tool.ts";

export const listWorkflowSchedules: VektorTool = {
  name: "list_workflow_schedules",
  description: "List cron schedules for workflow documents in the current space.",
  inputSchema: { type: "object", properties: {} },
  available: (config) => !config.jobToken,
  run: (_args, config) => spaceRequest(config, "/workflows/schedules"),
};
