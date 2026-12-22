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

export interface JsModuleImport {
  specifier: string;
  /** What is imported by name, `default` included; empty for a namespace. */
  names: string[];
}

/** A tagged template; `lines` has the source line on which each of its strings starts. */
export interface JsModuleTemplate {
  tag: string;
  strings: string[];
  lines: number[];
}

export interface JsModule {
  imports: JsModuleImport[];
  exports: string[];
  templates: JsModuleTemplate[];
}

/** Reads a module without running it. Throws on a syntax error. */
export function parseJsModule(source: string): JsModule;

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

export interface EngineSettings {
  maxConcurrentJobs: number;
  tools: string[];
  globals: string;
}

export interface JobSource {
  scope: string;
  script: string;
  inputs: Record<string, unknown>;
  timeoutMs?: number;
  callbackUrl?: string;
}

export interface HostRequest {
  kind: "call" | "publish" | "send" | "resolve";
  scope: string;
  name: string;
  args: unknown[];
}

export type HostAnswer = { value: unknown } | { error: string };

export interface RunEvent {
  type: "log" | "released" | "ended";
  scope: string;
  message?: string;
  withResult?: boolean;
  output?: unknown;
  error?: string;
  steps?: unknown;
  droppedSteps?: number;
}

export interface EngineStats {
  active: number;
  waiting: number;
  queuedTotal: number;
  succeededTotal: number;
  failedTotal: number;
}

export class RunControl {
  cancel(): void;
  touch(): void;
}

type Ask = (request: HostRequest) => Promise<HostAnswer>;
type Tell = (event: RunEvent) => void;

export class JobEngine {
  constructor(settings: EngineSettings);
  stats(): EngineStats;
  run(source: JobSource, ask: Ask, tell: Tell): RunControl;
  runWorkflow(
    source: JobSource,
    resume: Record<string, Record<string, unknown>>,
    ask: Ask,
    tell: Tell,
  ): RunControl;
  runRemote(source: JobSource, ask: Ask, tell: Tell): RunControl;
  answer(
    runId: string,
    token: string,
    name: string,
    args: unknown[],
  ): Promise<HostAnswer | null>;
}
