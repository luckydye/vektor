export type RunnerHost = { url: string; token: string };

export type JobRequest = {
  kind: "job";
  runId: string;
  script: string;
  inputs: Record<string, unknown>;
  prelude: string;
  host: RunnerHost;
};

export type AgentRequest = {
  kind: "agent";
  runId: string;
  sessionId: string;
  environmentId?: string;
  agent: string;
  prompt: string;
  mcp: { url: string; headers: Record<string, string> };
  host: RunnerHost;
};

export type AgentCloseRequest = { kind: "agent.close"; sessionId: string };

export type DescribeRequest = { kind: "describe" };

export type RunnerRequest =
  | JobRequest
  | AgentRequest
  | AgentCloseRequest
  | DescribeRequest;

export type RunnerDescription = { agents: string[] };

export const NO_AGENTS: RunnerDescription = { agents: [] };

export type JobResult = { output?: unknown; error?: string };

export type SessionStopReason = "end_turn" | "cancelled" | "error";

export type PromptResult = { stopReason: SessionStopReason; error?: string };
