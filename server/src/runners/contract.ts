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

type AgentCloseRequest = { kind: "agent.close"; sessionId: string };

type DescribeRequest = { kind: "describe" };

export type RunnerRequest =
  | JobRequest
  | AgentRequest
  | AgentCloseRequest
  | DescribeRequest;

export type RunnerDescription = { agents: string[] };

export const NO_AGENTS: RunnerDescription = { agents: [] };

/** What a machine can run, as shown to people and to the models that pick one. */
export type RunnerTarget = {
  name: string;
  kind: "node" | "runner";
  agents: string[];
  os?: string;
  workdir?: string;
  maxSessions?: number;
  shared?: boolean;
};

export type JobResult = { output?: unknown; error?: string };

type SessionStopReason = "end_turn" | "cancelled" | "error";

export type PromptResult = { stopReason: SessionStopReason; error?: string };
