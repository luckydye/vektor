import type { AgentEvent as AgentTurnEvent } from "@vektorapp/agent";

/** `screen` comes from agents on a runner that work on a remote desktop. */
export type AgentEvent = AgentTurnEvent | ScreenEvent;

export type ScreenEvent = {
  type: "screen";
  sessionId: string;
  runner: string;
  task: string;
};
