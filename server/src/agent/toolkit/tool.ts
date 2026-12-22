import type { ToolCallStream } from "@vektorapp/agent";
import type { ToolConfig } from "#agent/toolkit/config.ts";
import type { ToolWorkspace } from "#agent/toolkit/workspace.ts";

export type ToolInputSchema = {
  type: "object";
  properties: Record<string, unknown>;
  required?: string[];
};

/** A tool offered to every client: Vektor's own agent, its shell and scripts, and MCP. */
export type VektorTool = {
  name: string;
  description: string;
  inputSchema: ToolInputSchema | ((config: ToolConfig) => ToolInputSchema);
  /** Longer results lose their middle when the agent calls it; 6000 characters unless set. */
  maxResultChars?: number;
  /** Always, unless set. */
  available?(config: ToolConfig): boolean;
  run(
    args: Record<string, unknown>,
    config: ToolConfig,
    workspace?: ToolWorkspace,
  ): unknown;
  /** Lets the agent carry the call out while the model is still writing its arguments. */
  stream?(config: ToolConfig, signal?: AbortSignal): ToolCallStream;
};
