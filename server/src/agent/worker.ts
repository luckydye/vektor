/// <reference lib="webworker" />
import { promisify } from "node:util";
import { gunzipSync, gzip as gzipCallback } from "node:zlib";
import type { Bash } from "just-bash";
import type { AgentSpace, ScreenContext, VektorMcpConfig } from "#agent/tools.ts";
import type {
  ChatMessage,
  InstanceAIProvider,
  IntegrationAIProvider,
} from "#ai/types.ts";
import { createBunFetch } from "#platform/bun/fetch.ts";
import { nativePdfReader } from "#platform/bun/pdf.ts";
import { CodeVm } from "./code.ts";
import {
  type AgentEvent,
  type AgentHost,
  type AgentResult,
  type AgentTurnSetup,
  createAgentShell,
  runAgentPrompt,
} from "./core.ts";
import type { IntegrationAgentSurface } from "./integrations.ts";
import { AgentTurnError } from "./turnError.ts";

export type AgentWorkerProvider =
  | InstanceAIProvider
  | Omit<IntegrationAIProvider, "accessToken">;

type AgentTurnRequest = {
  chatId: string;
  messages: ChatMessage[];
  apiUrl: string;
  spaceId: string;
  documentId?: string;
  skipDocumentContext?: boolean;
  connectedProviders: string[];
  integrationSurface: IntegrationAgentSurface;
  userProfile?: string;
  timeZone?: string;
  sessionSections?: string;
  spaceSystemPrompt?: string;
  userId?: string | null;
  provider?: AgentWorkerProvider;
  jobToken: string;
  spaces?: AgentSpace[];
  shellSnapshot?: string | null;
  allowedTools?: readonly string[];
  idAliases?: Record<string, string>;
  screen?: ScreenContext;
  voiceTurn?: boolean;
  voiceContext?: string;
};

export type AgentHostCall =
  | { method: "reserveAITokens"; args: [spaceId: string, inputTokens: number] }
  | {
      method: "settleAITokens";
      args: [reservationId: number, actualTokens: number | undefined];
    }
  | {
      method: "runIntegrationCommand";
      args: [Parameters<AgentHost["runIntegrationCommand"]>[0]];
    }
  | { method: "integrationAccessToken"; args: [turnId: number] };

export type AgentWorkerRequest =
  | { type: "run"; turnId: number; request: AgentTurnRequest }
  | { type: "abort"; turnId: number }
  | { type: "hostResult"; callId: number; ok: true; value: unknown }
  | { type: "hostResult"; callId: number; ok: false; error: string };

export type AgentWorkerResponse =
  | { type: "event"; turnId: number; event: AgentEvent }
  | { type: "setup"; turnId: number; setup: AgentTurnSetup }
  | {
      type: "step";
      turnId: number;
      messages: ChatMessage[];
      shellSnapshot?: string;
    }
  | { type: "done"; turnId: number; result: AgentResult }
  | {
      type: "failed";
      turnId: number;
      error: string;
      aborted: boolean;
      messages: ChatMessage[] | null;
    }
  | ({ type: "hostCall"; callId: number } & AgentHostCall);

const ctx = self as unknown as {
  onmessage: ((event: MessageEvent<AgentWorkerRequest>) => void) | null;
  postMessage: (message: AgentWorkerResponse) => void;
};

type AgentSession = {
  bash: Bash;
  codeVm: CodeVm;
  mcpConfigRef: { current: VektorMcpConfig };
  connectedProviders: string[];
  integrationSurface: IntegrationAgentSurface;
  updatedAt: number;
};

type SerializedShellEntry =
  | {
      path: string;
      type: "file";
      contentBase64: string;
      mode: number;
      mtime: number;
    }
  | {
      path: string;
      type: "directory";
      mode: number;
      mtime: number;
    }
  | {
      path: string;
      type: "symlink";
      target: string;
      mode: number;
      mtime: number;
    };

type SerializedShellState = {
  version: 1;
  cwd: string;
  env: Record<string, string>;
  entries: SerializedShellEntry[];
};

const sessionStore = new Map<string, AgentSession>();
const SESSION_TTL_MS = 1000 * 60 * 60;

function getSessionKey(options: {
  chatId: string;
  spaceId: string;
  documentId?: string;
}): string {
  return `${options.spaceId}:${options.documentId ?? ""}:${options.chatId}`;
}

function sweepExpiredSessions(now: number) {
  for (const [key, session] of sessionStore.entries()) {
    if (now - session.updatedAt > SESSION_TTL_MS) {
      session.codeVm.dispose();
      sessionStore.delete(key);
    }
  }
}

const gzip = promisify(gzipCallback);

function normalizeSnapshotRoot(path: string): string {
  return path.length > 1 ? path.replace(/\/+$/, "") : path;
}

function snapshotRoots(bash: Bash): string[] {
  const home = bash.getEnv().HOME;
  const candidates = [home, bash.getCwd()].filter(
    (path): path is string => typeof path === "string" && path.startsWith("/"),
  );
  return [...new Set(candidates.map(normalizeSnapshotRoot))];
}

function snapshotPathAllowed(path: string, roots: string[]): boolean {
  return roots.some(
    (root) =>
      root === "/" ||
      path === root ||
      path.startsWith(`${root}/`) ||
      root.startsWith(`${path}/`),
  );
}

async function shellFingerprint(bash: Bash): Promise<string> {
  const entries: string[] = [];
  const roots = snapshotRoots(bash);
  for (const path of bash.fs.getAllPaths().sort()) {
    if (!snapshotPathAllowed(path, roots)) continue;
    const stat = await bash.fs.lstat(path);
    const kind = stat.isSymbolicLink ? "l" : stat.isDirectory ? "d" : "f";
    entries.push(`${path}\0${kind}\0${stat.size}\0${stat.mtime.getTime()}\0${stat.mode}`);
  }
  return JSON.stringify([bash.getCwd(), bash.getEnv(), entries]);
}

async function captureShellState(bash: Bash): Promise<string> {
  const entries: SerializedShellEntry[] = [];
  const roots = snapshotRoots(bash);
  for (const path of bash.fs.getAllPaths().sort()) {
    if (!snapshotPathAllowed(path, roots)) continue;
    const stat = await bash.fs.lstat(path);
    const mtime = stat.mtime.getTime();
    if (stat.isSymbolicLink) {
      entries.push({
        path,
        type: "symlink",
        target: await bash.fs.readlink(path),
        mode: stat.mode,
        mtime,
      });
      continue;
    }
    if (stat.isDirectory) {
      entries.push({
        path,
        type: "directory",
        mode: stat.mode,
        mtime,
      });
      continue;
    }
    entries.push({
      path,
      type: "file",
      contentBase64: Buffer.from(await bash.fs.readFileBuffer(path)).toString("base64"),
      mode: stat.mode,
      mtime,
    });
  }

  const state: SerializedShellState = {
    version: 1,
    cwd: bash.getCwd(),
    env: bash.getEnv(),
    entries,
  };
  return (await gzip(Buffer.from(JSON.stringify(state), "utf-8"))).toString("base64");
}

function parseShellState(snapshot: string): SerializedShellState {
  return JSON.parse(
    gunzipSync(Buffer.from(snapshot, "base64")).toString("utf-8"),
  ) as SerializedShellState;
}

async function restoreShellState(bash: Bash, state: SerializedShellState) {
  const sortedEntries = [...state.entries].sort((left, right) =>
    left.path.localeCompare(right.path),
  );
  for (const entry of sortedEntries) {
    if (entry.type === "directory") {
      await bash.fs.mkdir(entry.path, { recursive: true });
      await bash.fs.chmod(entry.path, entry.mode);
      await bash.fs.utimes(entry.path, new Date(entry.mtime), new Date(entry.mtime));
      continue;
    }
    if (entry.type === "symlink") {
      await bash.fs.symlink(entry.target, entry.path);
      await bash.fs.chmod(entry.path, entry.mode);
      await bash.fs.utimes(entry.path, new Date(entry.mtime), new Date(entry.mtime));
      continue;
    }
    await bash.fs.writeFile(
      entry.path,
      Buffer.from(entry.contentBase64, "base64"),
      "binary",
    );
    await bash.fs.chmod(entry.path, entry.mode);
    await bash.fs.utimes(entry.path, new Date(entry.mtime), new Date(entry.mtime));
  }
}

async function getOrCreateSession(options: AgentTurnRequest): Promise<AgentSession> {
  const now = Date.now();
  sweepExpiredSessions(now);
  const key = getSessionKey(options);
  const existing = sessionStore.get(key);
  if (existing) {
    existing.mcpConfigRef.current = {
      fetch: workerFetch,
      pdf: nativePdfReader,
      apiUrl: options.apiUrl,
      spaceId: options.spaceId,
      jobToken: options.jobToken,
      documentId: options.documentId,
      connectedProviders: options.connectedProviders,
      allowedTools: options.allowedTools,
      idAliases: options.idAliases,
    };
    existing.updatedAt = now;
    return existing;
  }

  const parsedShellState = options.shellSnapshot
    ? parseShellState(options.shellSnapshot)
    : null;
  const mcpConfigRef = {
    current: {
      fetch: workerFetch,
      pdf: nativePdfReader,
      apiUrl: options.apiUrl,
      spaceId: options.spaceId,
      jobToken: options.jobToken,
      documentId: options.documentId,
      connectedProviders: options.connectedProviders,
      allowedTools: options.allowedTools,
      idAliases: options.idAliases,
    } satisfies VektorMcpConfig,
  };
  const bash = createAgentShell(mcpConfigRef, workerFetch, {
    cwd: parsedShellState?.cwd,
    env: parsedShellState?.env,
    integrationCommands: options.integrationSurface.commands,
    userId: options.userId ?? null,
    host: workerHost,
  });
  const session: AgentSession = {
    bash,
    codeVm: new CodeVm({ bash, config: mcpConfigRef, fetch: workerFetch }),
    mcpConfigRef,
    connectedProviders: options.connectedProviders,
    integrationSurface: options.integrationSurface,
    updatedAt: now,
  };
  sessionStore.set(key, session);
  if (parsedShellState) {
    await restoreShellState(session.bash, parsedShellState);
  }
  return session;
}

let nextCallId = 1;
const hostCalls = new Map<
  number,
  { resolve: (value: unknown) => void; reject: (error: Error) => void }
>();

function callHost<T>(call: AgentHostCall): Promise<T> {
  const callId = nextCallId++;
  return new Promise<T>((resolve, reject) => {
    hostCalls.set(callId, { resolve: resolve as (value: unknown) => void, reject });
    ctx.postMessage({ type: "hostCall", callId, ...call });
  });
}

const workerFetch = createBunFetch();

const workerHost: AgentHost = {
  async reserveAITokens(spaceId, inputTokens) {
    const reservationId = await callHost<number>({
      method: "reserveAITokens",
      args: [spaceId, inputTokens],
    });
    return (actualTokens) =>
      callHost<void>({ method: "settleAITokens", args: [reservationId, actualTokens] });
  },
  runIntegrationCommand(request) {
    return callHost({ method: "runIntegrationCommand", args: [request] });
  },
};

const turnControllers = new Map<number, AbortController>();

const STEP_SNAPSHOT_INTERVAL_MS = 60_000;

async function runTurn(turnId: number, request: AgentTurnRequest): Promise<void> {
  const controller = new AbortController();
  turnControllers.set(turnId, controller);
  let lastSnapshotAt = Date.now();
  try {
    const session = await getOrCreateSession(request);
    let savedFingerprint = await shellFingerprint(session.bash);
    const { provider } = request;
    const result = await runAgentPrompt({
      ...request,
      provider:
        provider?.provider === "integration"
          ? {
              ...provider,
              accessToken: () =>
                callHost<string>({ method: "integrationAccessToken", args: [turnId] }),
            }
          : provider,
      connectedProviders: session.connectedProviders,
      integrationSurface: session.integrationSurface,
      host: workerHost,
      fetch: workerFetch,
      pdf: nativePdfReader,
      bash: session.bash,
      codeVm: session.codeVm,
      signal: controller.signal,
      onEvent: (event) => ctx.postMessage({ type: "event", turnId, event }),
      onSetup: (setup) => ctx.postMessage({ type: "setup", turnId, setup }),
      onStep: async (messages) => {
        let shellSnapshot: string | undefined;
        if (Date.now() - lastSnapshotAt >= STEP_SNAPSHOT_INTERVAL_MS) {
          lastSnapshotAt = Date.now();
          const fingerprint = await shellFingerprint(session.bash);
          if (fingerprint !== savedFingerprint) {
            shellSnapshot = await captureShellState(session.bash);
            savedFingerprint = fingerprint;
          }
        }
        ctx.postMessage({
          type: "step",
          turnId,
          messages,
          ...(shellSnapshot ? { shellSnapshot } : {}),
        });
      },
    });
    session.updatedAt = Date.now();
    ctx.postMessage({
      type: "done",
      turnId,
      result: { ...result, shellSnapshot: await captureShellState(session.bash) },
    });
  } catch (error) {
    ctx.postMessage({
      type: "failed",
      turnId,
      error: error instanceof Error ? error.message : String(error),
      aborted: error instanceof Error && error.name === "AbortError",
      messages: error instanceof AgentTurnError ? error.messages : null,
    });
  } finally {
    turnControllers.delete(turnId);
  }
}

ctx.onmessage = (event) => {
  const message = event.data;
  if (message.type === "run") {
    void runTurn(message.turnId, message.request);
  } else if (message.type === "abort") {
    turnControllers.get(message.turnId)?.abort();
  } else {
    const call = hostCalls.get(message.callId);
    if (!call) throw new Error(`Unknown host call ${message.callId}`);
    hostCalls.delete(message.callId);
    if (message.ok) call.resolve(message.value);
    else call.reject(new Error(message.error));
  }
};
