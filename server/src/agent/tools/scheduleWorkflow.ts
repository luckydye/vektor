import { spaceRequest } from "#agent/toolkit/api.ts";
import { expectObject, expectString } from "#agent/toolkit/arguments.ts";
import type { VektorTool } from "#agent/toolkit/tool.ts";

export const scheduleWorkflow: VektorTool = {
  name: "schedule_workflow",
  description:
    "Create a cron schedule that runs a workflow document on a recurring basis. " +
    "cronExpression is a standard 5-field expression (minute hour day month weekday), " +
    'e.g. "*/5 * * * *" for every 5 minutes — minute resolution is the finest cron ' +
    'cadence supported. For a cadence faster than a minute (e.g. "poll every 10 ' +
    'seconds"), loop with a delay inside the workflow script itself instead of trying ' +
    "to express that in cronExpression.",
  inputSchema: {
    type: "object",
    properties: {
      documentId: {
        type: "string",
        description: "Workflow document ID to run",
      },
      cronExpression: {
        type: "string",
        description: 'Standard 5-field cron expression, e.g. "0 6 * * 1"',
      },
      timezone: {
        type: "string",
        description:
          'IANA timezone for evaluating the expression, e.g. "Europe/Berlin". Defaults to the server\'s local time.',
      },
      inputs: {
        type: "object",
        description: "Runtime inputs passed to the workflow script on each run",
      },
      enabled: {
        type: "boolean",
        description: "Whether the schedule is active (default true)",
      },
    },
    required: ["documentId", "cronExpression"],
  },
  available: (config) => !config.jobToken,
  run: (args, config) =>
    spaceRequest(config, "/workflows/schedules", {
      method: "POST",
      body: {
        documentId: expectString(args, "documentId"),
        cronExpression: expectString(args, "cronExpression"),
        timezone: expectString(args, "timezone", { optional: true }),
        inputs: expectObject(args, "inputs", { optional: true }),
        enabled: typeof args.enabled === "boolean" ? args.enabled : undefined,
      },
    }),
};
