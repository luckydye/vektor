import type { AcpTurnEnd, AcpUpdate } from "@vektorapp/agent/acp";
import type { McpServer, PermissionPolicy } from "@vektorapp/agent/acp/process";
import type { ScreenInputEvent } from "#runners/nodes/protocol.ts";

export type SessionInit = {
  sessionId: string;
  environmentId?: string;
  cwd: string;
  mcp: McpServer;
  policy: PermissionPolicy;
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
  prompt(text: string, onUpdate: (update: AcpUpdate) => void): Promise<AcpTurnEnd>;
  cancel(): void;
  screen?(): ScreenSession;
  close(): Promise<void>;
}

export interface Adapter {
  open(init: SessionInit): Promise<AdapterSession>;
}
