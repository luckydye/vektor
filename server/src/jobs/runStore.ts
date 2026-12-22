import { invoke } from "#core/client.ts";
import type { RunStatus, StoredRun } from "#core/types.ts";
import type { SpaceStore } from "#db/client/store.ts";
import { appLogger } from "#observability/logger.ts";
import type { Platform } from "#platform/platform.ts";
import { sendSyncEvent } from "#realtime/events.ts";
import { realtimeTopics } from "#realtime/protocol.ts";

export type RunState = StoredRun & { abort?: () => void };

export const activeRuns = new Map<string, RunState>();

const settledRuns = new EventTarget();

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

const MAX_STRING_CHARS = 2_000;
const MAX_ARRAY_ITEMS = 20;
const MAX_OBJECT_ENTRIES = 20;

function isSecretKey(key: string): boolean {
  const lower = key.toLowerCase();
  return ["key", "token", "secret", "password", "authorization", "cookie"].some(
    (needle) => lower.includes(needle),
  );
}

function summarizeString(value: string): string {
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
  const runId = await invoke(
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

export function getRun(runId: string): RunState | undefined {
  return activeRuns.get(runId);
}

export function setRunStatus(platform: Platform, runId: string, status: RunStatus): void {
  const run = activeRuns.get(runId);
  if (!run) return;
  if (run.status === "cancelled" && status === "failed") return;
  run.status = status;
  if (status === "running" && !run.startedAt) run.startedAt = new Date();
  void persistStatus(resolveStore(platform, run.spaceId), runId, run);
  emitRunChanged(runId, run);
}

export function setRunAbort(runId: string, abort: () => void): void {
  const run = activeRuns.get(runId);
  if (run) run.abort = abort;
}

export function setRunError(platform: Platform, runId: string, error: string): void {
  const run = activeRuns.get(runId);
  if (!run || run.status === "cancelled") return;
  run.error = summarizeString(error);
  track(
    invoke(resolveStore(platform, run.spaceId), "runs.error", {
      runId,
      error: run.error,
    }),
  );
  emitRunChanged(runId, run);
}

export function appendRunLog(
  platform: Platform,
  runId: string,
  message: string,
  level: "info" | "error" = "info",
): void {
  const run = activeRuns.get(runId);
  if (!run) return;
  track(
    invoke(resolveStore(platform, run.spaceId), "runs.log", {
      runId,
      message: summarizeString(message),
      level,
    }),
  );
}

export async function writeRunResult(
  platform: Platform,
  runId: string,
  output: Record<string, unknown>,
): Promise<void> {
  const run = activeRuns.get(runId);
  if (!run) return;
  const store = resolveStore(platform, run.spaceId);
  await invoke(store, "runs.writeResult", { runId, output });
  const persisted = await invoke(store, "runs.get", { runId });
  if (persisted) {
    run.resultArtifactPath = persisted.resultArtifactPath;
    emitRunChanged(runId, run);
  }
}

export async function drainRunLogs(platform: Platform, runId: string): Promise<void> {
  const run = activeRuns.get(runId);
  if (!run) return;
  await Promise.all([...pendingWrites]);
  const store = resolveStore(platform, run.spaceId);
  await invoke(store, "runs.drainLogs", { runId });
}

export async function finalizeRun(platform: Platform, runId: string): Promise<void> {
  const run = activeRuns.get(runId);
  if (!run) return;
  await drainRunLogs(platform, runId);
  if (run.status === "pending" || run.status === "running") run.status = "completed";
  run.completedAt ??= new Date();
  const store = resolveStore(platform, run.spaceId);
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
  const store = resolveStore(platform, run.spaceId);
  if (run.abort) {
    // The core drops a cancelled run at once; the script still has to unwind and log.
    await invoke(store, "runs.status", { runId, status: run.status });
    emitRunChanged(runId, run);
    run.abort();
    return;
  }

  await invoke(store, "runs.cancel", { runId });
  emitRunChanged(runId, run);
  activeRuns.delete(runId);
  settledRuns.dispatchEvent(new Event(runId));
}

function resolveStore(platform: Platform, spaceId: string): SpaceStore {
  return { platform, spaceId };
}

export async function getRunForRead(
  store: SpaceStore,
  runId: string,
): Promise<RunState | undefined> {
  const active = activeRuns.get(runId);
  if (active && active.spaceId === store.spaceId) return active;
  return (await invoke(store, "runs.get", { runId })) ?? undefined;
}

export async function listRuns(
  store: SpaceStore,
  options?: {
    sourceExtensionId?: string | null;
    documentId?: string | null;
    cursor?: string | null;
    limit?: number;
  },
): Promise<{ runs: Array<{ runId: string; run: RunState }>; nextCursor: string | null }> {
  const page = await invoke(store, "runs.list", {
    sourceExtensionId: options?.sourceExtensionId,
    documentId: options?.documentId,
    cursor: options?.cursor,
    limit: options?.limit,
  });
  const merged = page.runs.map(({ id, run }) => {
    const active = activeRuns.get(id);
    return {
      runId: id,
      run: active && active.spaceId === store.spaceId ? active : run,
    };
  });
  const filtered = options?.sourceExtensionId
    ? merged.filter(({ run }) => run.sourceExtensionId === options.sourceExtensionId)
    : merged;
  return { runs: filtered, nextCursor: page.nextCursor };
}

export async function getLatestRunIdForDoc(
  store: SpaceStore,
  documentId: string,
): Promise<string | undefined> {
  const latest = await invoke(store, "runs.latestForDoc", {
    documentId,
  });
  let latestId = latest ?? undefined;
  let latestCreatedAt = latestId
    ? (await invoke(store, "runs.get", { runId: latestId }))?.createdAt
    : undefined;
  for (const [runId, run] of activeRuns) {
    if (run.spaceId !== store.spaceId || run.documentId !== documentId) continue;
    if (!latestCreatedAt || run.createdAt > latestCreatedAt) {
      latestId = runId;
      latestCreatedAt = run.createdAt;
    }
  }
  return latestId;
}
