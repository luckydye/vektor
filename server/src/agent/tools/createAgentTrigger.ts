import { spaceRequest } from "#agent/toolkit/api.ts";
import { expectObject, expectString } from "#agent/toolkit/arguments.ts";
import { botChannelOf } from "#agent/toolkit/bots.ts";
import type { VektorTool } from "#agent/toolkit/tool.ts";

export const createAgentTrigger: VektorTool = {
  name: "create_agent_trigger",
  description:
    "Have the agent run a prompt later, as a new chat session of the current user: " +
    'reminders ("remind me on 24 Dec to call mom") and recurring tasks. ' +
    "Give runAt for a one-time trigger or cronExpression for a recurring one. " +
    "Instead of a time, give a realtime topic and a sessionId to react to something that happens: " +
    'the event arrives as a message from "trigger (event)" with its data. Topics: ' +
    '"space:properties" (a property or label changed), "space:documents" and "document:<id>", ' +
    '"space:document-tree", "series:<name>", "space:workflow-runs" or "workflow-run:<id>", "space:chat". ' +
    "Write the prompt as an instruction to the agent that fires, with all the context it will need, " +
    "since it starts with none of this conversation.",
  inputSchema: {
    type: "object",
    properties: {
      prompt: {
        type: "string",
        description: 'What the agent is told, e.g. "Remind the user to call mom."',
      },
      runAt: {
        type: "string",
        description:
          "ISO 8601 date-time with offset, e.g. 2026-12-24T09:00:00+01:00. Must be in the future.",
      },
      cronExpression: {
        type: "string",
        description: 'Standard 5-field cron expression, e.g. "0 9 * * 1".',
      },
      timezone: {
        type: "string",
        description: 'IANA timezone for cronExpression, e.g. "Europe/Berlin".',
      },
      sessionId: {
        type: "string",
        description:
          "A bot's channel or thread to post the prompt into, instead of a new chat session. " +
          "Required with topic; a bot defaults to its own channel.",
      },
      topic: {
        type: "string",
        description:
          'A realtime topic to watch, e.g. "space:properties" or "document:<id>".',
      },
      match: {
        type: "object",
        description:
          "Optional pattern over the watched event's data; every field must match. An object also " +
          'matches when any element of an array matches, so {"changes": {"propertyKey": "status"}} ' +
          "watches one property among several changes. Values compare exactly.",
      },
      quiet: {
        type: "boolean",
        description:
          "With a topic: note the event for the next round instead of starting one (default false).",
      },
    },
    required: ["prompt"],
  },
  run(args, config) {
    const topic = expectString(args, "topic", { optional: true });
    const sessionId = expectString(args, "sessionId", { optional: true });
    return spaceRequest(config, "/agent-triggers", {
      method: "POST",
      body: {
        prompt: expectString(args, "prompt"),
        runAt: expectString(args, "runAt", { optional: true }),
        cronExpression: expectString(args, "cronExpression", { optional: true }),
        timezone: expectString(args, "timezone", { optional: true }),
        topic,
        sessionId: sessionId ?? (topic && botChannelOf(config)) ?? undefined,
        match: expectObject(args, "match", { optional: true }),
        quiet: typeof args.quiet === "boolean" ? args.quiet : undefined,
      },
    });
  },
};
