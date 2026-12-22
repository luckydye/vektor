import type { ChatImage, ToolDefinition } from "./types.ts";
import type { Workspace } from "./workspace/workspace.ts";

export type ToolContext = {
  workspace: Workspace;
  signal?: AbortSignal;
  /** Ends the turn after this round of tools; `text` becomes the reply when nothing was said yet. */
  endTurn: (text?: string) => void;
};

/** A tool call that is carried out while the model is still writing its arguments. */
export type ToolCallStream = {
  push(argumentsDelta: string): void;
  /** The arguments are complete; some providers only ever send them here. */
  finish(args: string): Promise<unknown>;
  cancel(): void;
};

export type AgentTool = {
  name: string;
  description: string;
  /** JSON schema of the arguments. */
  parameters: object;
  /** Longer results lose their middle; 6000 characters unless set. */
  maxResultChars?: number;
} & (
  | { run(args: Record<string, unknown>, context: ToolContext): unknown }
  | { stream(context: Omit<ToolContext, "endTurn">): ToolCallStream }
);

/** A result the model gets to see; the description stands in for it wherever images are not kept. */
export type ToolImage = {
  kind: "image";
  mediaType: ChatImage["mediaType"];
  data: string;
  key: string;
  description: string;
  meta?: unknown;
};

export function isToolImage(value: unknown): value is ToolImage {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { kind?: unknown }).kind === "image"
  );
}

/** Throw it to report a failure whose result is more than a message. */
export class ToolFailure extends Error {
  constructor(readonly result: unknown) {
    super("The tool failed");
  }
}

export function describeTool({
  name,
  description,
  parameters,
}: AgentTool): ToolDefinition {
  return { type: "function", function: { name, description, parameters } };
}

const MAX_RESULT_CHARS = 6_000;

export function clipResult(content: string, limit = MAX_RESULT_CHARS): string {
  if (content.length <= limit) return content;
  const tail = Math.min(2_000, Math.floor(limit / 3));
  return [
    content.slice(0, limit - tail),
    "",
    `[Output truncated — ${(content.length - limit).toLocaleString()} middle characters not shown. For structured tools, narrow the query or request a smaller page and continue with nextCursor from the response tail. For bash output, rerun the command with output redirected to a file.]`,
    "",
    content.slice(-tail),
  ].join("\n");
}
