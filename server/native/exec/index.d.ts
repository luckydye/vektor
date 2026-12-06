export interface JsExecGlobals {
  argv: string[];
  cwd: string;
  env: string[][];
  platform: string;
  version: string;
}

export interface JsExecOptions {
  timeoutMs?: number;
  filename?: string;
}

export interface JsExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export function evalJsSync(
  code: string,
  globals: JsExecGlobals,
  options?: JsExecOptions,
): JsExecResult;

export interface VmOptions {
  timeoutMs?: number;
  loopIterationLimit?: number;
  stackSizeMb?: number;
}

export type VmEventType = "log" | "call" | "done" | "error";

export interface VmEvent {
  type: VmEventType;
  callId?: string;
  name?: string;
  args?: unknown[];
  bytes?: Buffer;
  message?: string;
  output?: unknown;
}

export function vmCreate(
  prelude: string,
  code: string,
  inputs: Record<string, unknown>,
  options: VmOptions | undefined | null,
  onEvent: (event: VmEvent) => void,
): number;

export function vmResolve(id: number, callId: string, value: unknown): void;

export function vmResolveBytes(id: number, callId: string, bytes: Buffer): void;

export function vmReject(id: number, callId: string, message: string): void;

export function vmTouch(id: number): void;

export function vmDestroy(id: number): void;
