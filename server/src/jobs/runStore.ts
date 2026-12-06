import { invoke } from "#core/client.ts";
import { openSpaceStore, type SpaceStore } from "#db/client/store.ts";
import { appLogger } from "#observability/logger.ts";
import type { Platform } from "#platform/platform.ts";
import { sendSyncEvent } from "#realtime/events.ts";
import { realtimeTopics } from "#realtime/protocol.ts";

export type RunStatus = "pending" | "running" | "completed" | "failed" | "cancelled";

export type RunState = {
  status: RunStatus;
  spaceId: string;
  /** Parent workflow document id. */
  documentId: string;
  initiatedByUserId: string | null;
  sourceExtensionId: string | null;
  runtimeInputs: Record<string, unknown>;
  resultArtifactPath: string | null;
  error: string | null;
  startedAt: Date | null;
  completedAt: Date | null;
  createdAt: Date;
  abort?: () => void;
};

type CoreRunState = Omit<RunState, "startedAt" | "completedAt" | "createdAt"> & {
  startedAt: number | null;
  completedAt: number | null;
  createdAt: number;
};

function toRunState(run: CoreRunState, spaceId: string): RunState {
  return {
    ...run,
    spaceId,
    startedAt: run.startedAt === null ? null : new Date(run.startedAt),
    completedAt: run.completedAt === null ? null : new Date(run.completedAt),
    createdAt: new Date(run.createdAt),
  };
}

/**
 * Active executions only. Persisted workflow runs are hidden, readonly child
 * documents of their workflow document, not rows in a dedicated run table.
 */
export const activeRuns = new Map<string, RunState>();

const settledRuns = new EventTarget();

/** Resolves once the run is no longer active, or after `timeoutMs`. */
export function waitForRunSettled(runId: string, timeoutMs: number): Promise<void> {
  if (!activeRuns.has(runId)) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      settledRuns.removeEventListener(runId, done);
      resolve();
    };
    const timer = setTimeout(done, timeoutMs);
    settledRuns.addEventListener(runId, done);
  });
}

export const RUN_STORE_RECOVERY_ERROR =
  "Workflow process restarted before this run completed";

const MAX_STRING_CHARS = 2_000;
const MAX_ARRAY_ITEMS = 20;
const MAX_OBJECT_ENTRIES = 20;

function isSecretKey(key: string): boolean {
  const lower = key.toLowerCase();
  return ["key", "token", "secret", "password", "authorization", "cookie"].some(
    (needle) => lower.includes(needle),
  );
}

export function summarizeString(value: string): string {
  if (value.length <= MAX_STRING_CHARS) return value;
  return `${value.slice(0, MAX_STRING_CHARS)}…(truncated ${
    value.length - MAX_STRING_CHARS
  } chars)`;
}

function summarizeValue(value: unknown, depth = 0): unknown {
  if (typeof value === "string") return summarizeString(value);
  if (value === null || typeof value !== "object") return value;
  if (depth >= 2) {
    return Array.isArray(value)
      ? { kind: "array", length: value.length }
      : { kind: "object", keys: Object.keys(value).slice(0, MAX_OBJECT_ENTRIES) };
  }
  if (Array.isArray(value)) {
    const items = value
      .slice(0, MAX_ARRAY_ITEMS)
      .map((item) => summarizeValue(item, depth + 1));
    return {
      kind: "array",
      length: value.length,
      truncatedItems: Math.max(0, value.length - MAX_ARRAY_ITEMS),
      items,
    };
  }
  const entries = Object.entries(value as Record<string, unknown>);
  const summarized: Record<string, unknown> = {};
  let truncated = 0;
  for (const [key, entry] of entries) {
    if (Object.keys(summarized).length >= MAX_OBJECT_ENTRIES) {
      truncated++;
      continue;
    }
    summarized[key] = isSecretKey(key) ? "[redacted]" : summarizeValue(entry, depth + 1);
  }
  if (truncated > 0) summarized.__truncatedKeys = truncated;
  return summarized;
}

function summarizeRecord(value: Record<string, unknown>): Record<string, unknown> {
  return summarizeValue(value) as Record<string, unknown>;
}

const pendingWrites = new Set<Promise<void>>();

function track(write: Promise<unknown>): void {
  const promise = write.then(
    () => undefined,
    (error) => {
      appLogger.warn("Workflow run write failed", { error });
    },
  );
  pendingWrites.add(promise);
  void promise.finally(() => pendingWrites.delete(promise));
}

function persistStatus(store: SpaceStore, runId: string, run: RunState): void {
  track(invoke(store, "runs.status", { runId, status: run.status }));
}

function emitRunChanged(runId: string, run: RunState): void {
  const data = {
    kind: "workflow_run_changed",
    runId,
    documentId: run.documentId,
    status: run.status,
  };
  sendSyncEvent(run.spaceId, {
    topic: realtimeTopics.workflowRuns,
    data: { ...data, runId },
  });
  sendSyncEvent(run.spaceId, { topic: realtimeTopics.workflowRun(runId), data });
}

export async function ensureSpaceRecovered(store: SpaceStore): Promise<void> {
  await invoke(store, "runs.ensureRecovered");
}

export async function createRun(
  store: SpaceStore,
  documentId: string,
  createdBy: string,
  initiatedByUserId: string | null = null,
  sourceExtensionId: string | null = null,
  runtimeInputs: Record<string, unknown> = {},
): Promise<string> {
  const runId = await invoke<string>(
    store,
    "runs.create",
    {
      documentId,
      owner: createdBy,
      sourceExtensionId,
      runtimeInputs: summarizeRecord(runtimeInputs),
    },
    { userId: createdBy },
  );
  const run: RunState = {
    status: "pending",
    spaceId: store.spaceId,
    documentId,
    initiatedByUserId,
    sourceExtensionId,
    runtimeInputs: summarizeRecord(runtimeInputs),
    resultArtifactPath: null,
    error: null,
    startedAt: null,
    completedAt: null,
    createdAt: new Date(),
  };
  activeRuns.set(runId, run);
  emitRunChanged(runId, run);
  return runId;
}

/** Synchronous read of an active run, used exclusively by the executor. */
export function getRun(runId: string): RunState | undefined {
  return activeRuns.get(runId);
}

export function setRunStatus(platform: Platform, runId: string, status: RunStatus): void {
  const run = activeRuns.get(runId);
  if (!run) return;
  if (run.status === "cancelled" && status === "failed") return;
  run.status = status;
  if (status === "running" && !run.startedAt) run.startedAt = new Date();
  void resolveStore(platform, run.spaceId).then((store) =>
    persistStatus(store, runId, run),
  );
  emitRunChanged(runId, run);
}

export function setRunAbort(runId: string, abort: () => void): void {
  const run = activeRuns.get(runId);
  if (run) run.abort = abort;
}

export function setRunError(platform: Platform, runId: string, error: string): void {
  const run = activeRuns.get(runId);
  if (!run) return;
  run.error = summarizeString(error);
  track(
    resolveStore(platform, run.spaceId).then((store) =>
      invoke(store, "runs.error", { runId, error: run.error }),
    ),
  );
  emitRunChanged(runId, run);
}

/** Buffer a log line; the core flushes them by count, by interval, and on finish. */
export function appendRunLog(
  platform: Platform,
  runId: string,
  message: string,
  level: "info" | "error" = "info",
): void {
  const run = activeRuns.get(runId);
  if (!run) return;
  track(
    resolveStore(platform, run.spaceId).then((store) =>
      invoke(store, "runs.log", {
        runId,
        message: summarizeString(message),
        level,
      }),
    ),
  );
}

export async function writeRunResult(
  platform: Platform,
  runId: string,
  output: Record<string, unknown>,
): Promise<void> {
  const run = activeRuns.get(runId);
  if (!run) return;
  const store = await resolveStore(platform, run.spaceId);
  await invoke(store, "runs.writeResult", { runId, output });
  const persisted = await invoke<CoreRunState | null>(store, "runs.get", { runId });
  if (persisted) {
    run.resultArtifactPath = persisted.resultArtifactPath;
    emitRunChanged(runId, run);
  }
}

/** Wait until every buffered log line is in the run's series. */
export async function drainRunLogs(platform: Platform, runId: string): Promise<void> {
  const run = activeRuns.get(runId);
  if (!run) return;
  await Promise.all([...pendingWrites]);
  const store = await resolveStore(platform, run.spaceId);
  await invoke(store, "runs.drainLogs", { runId });
}

export async function finalizeRun(platform: Platform, runId: string): Promise<void> {
  const run = activeRuns.get(runId);
  if (!run) return;
  await drainRunLogs(platform, runId);
  if (run.status === "pending" || run.status === "running") run.status = "completed";
  run.completedAt ??= new Date();
  const store = await resolveStore(platform, run.spaceId);
  await invoke(store, "runs.finalize", { runId });
  emitRunChanged(runId, run);
  await Promise.all([...pendingWrites]);
  activeRuns.delete(runId);
  settledRuns.dispatchEvent(new Event(runId));
}

export async function cancelRun(platform: Platform, runId: string): Promise<void> {
  const run = activeRuns.get(runId);
  if (!run || (run.status !== "pending" && run.status !== "running")) return;
  run.status = "cancelled";
  run.completedAt = new Date();
  const store = await resolveStore(platform, run.spaceId);
  await invoke(store, "runs.cancel", { runId });
  emitRunChanged(runId, run);

  // With an executor attached, cancelling is a request, not a teardown: the
  // script still has to unwind, and the logs its `finally` blocks produce are
  // often the most interesting part of a cancelled run.
  if (run.abort) {
    run.abort();
    return;
  }

  activeRuns.delete(runId);
  settledRuns.dispatchEvent(new Event(runId));
}

async function resolveStore(platform: Platform, spaceId: string): Promise<SpaceStore> {
  return openSpaceStore(platform, spaceId);
}

export async function getRunForRead(
  store: SpaceStore,
  runId: string,
): Promise<RunState | undefined> {
  const active = activeRuns.get(runId);
  if (active && active.spaceId === store.spaceId) return active;
  const run = await invoke<CoreRunState | null>(store, "runs.get", { runId });
  return run ? toRunState(run, store.spaceId) : undefined;
}

/** Cursor-paginated run history for a space, newest first. */
export async function listRuns(
  store: SpaceStore,
  options?: {
    sourceExtensionId?: string | null;
    documentId?: string | null;
    cursor?: string | null;
    limit?: number;
  },
): Promise<{ runs: Array<{ runId: string; run: RunState }>; nextCursor: string | null }> {
  const page = await invoke<{
    runs: Array<{ id: string; run: CoreRunState }>;
    nextCursor: string | null;
  }>(store, "runs.list", {
    sourceExtensionId: options?.sourceExtensionId,
    documentId: options?.documentId,
    cursor: options?.cursor,
    limit: options?.limit,
  });
  const merged = page.runs.map(({ id, run }) => {
    const active = activeRuns.get(id);
    return {
      runId: id,
      run:
        active && active.spaceId === store.spaceId
          ? active
          : toRunState(run, store.spaceId),
    };
  });
  const filtered = options?.sourceExtensionId
    ? merged.filter(({ run }) => run.sourceExtensionId === options.sourceExtensionId)
    : merged;
  return { runs: filtered, nextCursor: page.nextCursor };
}

/** Newest run for a document — a bounded lookup, not a full history scan. */
export async function getLatestRunIdForDoc(
  store: SpaceStore,
  documentId: string,
): Promise<string | undefined> {
  const latest = await invoke<string | null>(store, "runs.latestForDoc", {
    documentId,
  });
  let latestId = latest ?? undefined;
  let latestCreatedAt = latestId
    ? (await invoke<CoreRunState | null>(store, "runs.get", { runId: latestId }))
        ?.createdAt
    : undefined;
  for (const [runId, run] of activeRuns) {
    if (run.spaceId !== store.spaceId || run.documentId !== documentId) continue;
    if (!latestCreatedAt || run.createdAt.getTime() > latestCreatedAt) {
      latestId = runId;
      latestCreatedAt = run.createdAt.getTime();
    }
  }
  return latestId;
}

/** Drain writes so tests can observe the document store deterministically. */
export async function flushRunStoreForTests(): Promise<void> {
  await Promise.all([...pendingWrites]);
}

/** Drop in-memory state, simulating a fresh process (documents are untouched). */
export function resetRunStoreMemoryForTests(): void {
  activeRuns.clear();
  pendingWrites.clear();
}

/** Reset memory and delete all hidden workflow-run documents for a space. */
export async function clearRunStoreForTests(
  platform: Platform,
  spaceId: string,
): Promise<void> {
  await flushRunStoreForTests();
  resetRunStoreMemoryForTests();
  try {
    const store = await openSpaceStore(platform, spaceId);
    const page = await invoke<{ runs: Array<{ id: string }> }>(store, "runs.list", {
      limit: 10_000,
    });
    for (const { id } of page.runs) {
      await invoke(store, "documents.delete", { id });
    }
  } catch (error) {
    appLogger.warn("Failed to clear workflow run documents for tests", {
      spaceId,
      error,
    });
  }
}
