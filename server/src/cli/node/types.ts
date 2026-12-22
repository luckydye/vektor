import type { PromptResult } from "#runners/contract.ts";
import type { ScreenInputEvent } from "#runners/nodes/protocol.ts";

export type McpLaunch = {
  command: string;
  args: string[];
  env: Record<string, string>;
};

export type Policy = {
  workdir: string;
  readonly: boolean;
  autoApprove: boolean;
  allowShell: boolean;
  confirm(question: string): Promise<boolean>;
};

export type SessionInit = {
  sessionId: string;
  environmentId?: string;
  cwd: string;
  mcp: McpLaunch | null;
  policy: Policy;
  spaceId: string;
  jobToken: string;
};

export interface ScreenSession {
  media: ReadableStream<Uint8Array>;
  ended: Promise<void>;
  input(events: ScreenInputEvent[]): void;
  close(): void;
}

export interface AdapterSession {
  prompt(
    text: string,
    onUpdate: (update: Record<string, unknown>) => void,
  ): Promise<PromptResult>;
  cancel(): void;
  screen?(): ScreenSession;
  close(): Promise<void>;
}

export interface Adapter {
  open(init: SessionInit): Promise<AdapterSession>;
}
