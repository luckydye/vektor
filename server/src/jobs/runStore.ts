import { and, desc, eq, lt, or, sql } from "drizzle-orm";
import { config, positiveIntSetting } from "#config";
import { many } from "#db/client/query.ts";
import { openSpaceStore, type SpaceStore } from "#db/client/store.ts";
import { createId } from "#db/ids.ts";
import { document, property } from "#db/schema/space.ts";
import { propertyKeysChanged, touchDocument } from "#db/space/changeSeq.ts";
import {
  assertDocumentCanParent,
  type DocumentWithProperties,
  deleteDocument,
  getDocument,
} from "#db/space/documents.ts";
import { workflowRunDocumentType } from "#documents/types.ts";
import { ingestPoints } from "#events/events.ts";
import { appLogger } from "#observability/logger.ts";
import type { Platform } from "#platform/platform.ts";
import { sendSyncEvent } from "#realtime/events.ts";
import { realtimeTopics } from "#realtime/protocol.ts";
import { declareSeries } from "#series/catalog.ts";
import { workflowRunSeriesName } from "#utils/workflowRunLogs.ts";
import { writeWorkflowArtifact } from "./workflowArtifacts.ts";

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

/**
 * Active executions only. Persisted workflow runs are hidden, readonly child
 * documents of their workflow document, not rows in a dedicated run table.
 */
export const activeRuns = new Map<string, RunState>();

/** Dispatches an event named after the run id once it leaves `activeRuns`, logs written. */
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
const REDACTED_VALUE = "[redacted]";

const runProperty = {
  status: "_workflowRunStatus",
  initiatedByUserId: "_workflowRunInitiatedByUserId",
  sourceExtensionId: "_workflowRunSourceExtensionId",
  runtimeInputs: "_workflowRunRuntimeInputs",
  resultArtifactPath: "_workflowRunResultArtifactPath",
  error: "_workflowRunError",
  startedAt: "_workflowRunStartedAt",
  completedAt: "_workflowRunCompletedAt",
} as const;

function isSecretKey(key: string): boolean {
  return /key|token|secret|password|authorization|cookie/i.test(key);
}

function summarizeString(value: string): string {
  if (value.length <= MAX_STRING_CHARS) return value;
  return `${value.slice(0, MAX_STRING_CHARS)}…(truncated ${value.length - MAX_STRING_CHARS} chars)`;
}

function summarizeValue(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return summarizeString(value);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (value instanceof Date) return value.toISOString();
  if (Buffer.isBuffer(value)) return { kind: "buffer", bytes: value.byteLength };
  if (Array.isArray(value)) {
    if (depth >= 2) return { kind: "array", length: value.length };
    const items = value
      .slice(0, MAX_ARRAY_ITEMS)
      .map((item) => summarizeValue(item, depth + 1));
    return value.length > MAX_ARRAY_ITEMS
      ? {
          kind: "array",
          length: value.length,
          items,
          truncatedItems: value.length - MAX_ARRAY_ITEMS,
        }
      : items;
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (depth >= 2) {
      return {
        kind: "object",
        keys: Object.keys(record).slice(0, MAX_OBJECT_ENTRIES),
        truncatedKeys: Math.max(0, Object.keys(record).length - MAX_OBJECT_ENTRIES),
      };
    }
    const entries = Object.entries(record);
    const summary: Record<string, unknown> = {};
    for (const [index, [key, entryValue]] of entries.entries()) {
      if (index >= MAX_OBJECT_ENTRIES) {
        summary.__truncatedKeys = entries.length - MAX_OBJECT_ENTRIES;
        break;
      }
      summary[key] = isSecretKey(key)
        ? REDACTED_VALUE
        : summarizeValue(entryValue, depth + 1);
    }
    return summary;
  }
  return String(value);
}

function summarizeRecord(value: Record<string, unknown>): Record<string, unknown> {
  return summarizeValue(value) as Record<string, unknown>;
}

function parseInputs(value: string | undefined): Record<string, unknown> {
  if (!value) return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? summarizeRecord(parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function parseDate(value: string | undefined): Date | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function propertyValue(
  properties: DocumentWithProperties["properties"],
  key: string,
): string | undefined {
  const value = properties[key];
  return Array.isArray(value) ? value[0] : value;
}

function nullableProperty(value: string | null): string {
  return value ?? "";
}

function deserializeRun(
  _runId: string,
  doc: DocumentWithProperties,
): RunState | undefined {
  if (doc.type !== workflowRunDocumentType || !doc.parentId) return undefined;
  const properties = doc.properties;
  const status = propertyValue(properties, runProperty.status) as RunStatus | undefined;
  if (!status) return undefined;

  return {
    status,
    spaceId: "",
    documentId: doc.parentId,
    initiatedByUserId: propertyValue(properties, runProperty.initiatedByUserId) || null,
    sourceExtensionId: propertyValue(properties, runProperty.sourceExtensionId) || null,
    runtimeInputs: parseInputs(propertyValue(properties, runProperty.runtimeInputs)),
    resultArtifactPath: propertyValue(properties, runProperty.resultArtifactPath) || null,
    error: propertyValue(properties, runProperty.error) || null,
    startedAt: parseDate(propertyValue(properties, runProperty.startedAt)),
    completedAt: parseDate(propertyValue(properties, runProperty.completedAt)),
    createdAt: doc.createdAt,
  };
}

function runProperties(
  run: RunState,
): Array<{ key: string; value: string; type: string }> {
  return [
    { key: runProperty.status, value: run.status, type: "workflow-run-status" },
    {
      key: runProperty.initiatedByUserId,
      value: nullableProperty(run.initiatedByUserId),
      type: "user-id",
    },
    {
      key: runProperty.sourceExtensionId,
      value: nullableProperty(run.sourceExtensionId),
      type: "extension-id",
    },
    {
      key: runProperty.runtimeInputs,
      value: JSON.stringify(summarizeRecord(run.runtimeInputs)),
      type: "json",
    },
    {
      key: runProperty.resultArtifactPath,
      value: nullableProperty(run.resultArtifactPath),
      type: "artifact-key",
    },
    { key: runProperty.error, value: nullableProperty(run.error), type: "text" },
    {
      key: runProperty.startedAt,
      value: run.startedAt?.toISOString() ?? "",
      type: "datetime",
    },
    {
      key: runProperty.completedAt,
      value: run.completedAt?.toISOString() ?? "",
      type: "datetime",
    },
  ];
}

async function writeRunToDocument(
  store: SpaceStore,
  runId: string,
  run: RunState,
): Promise<void> {
  const now = new Date();
  await touchDocument(
    store,
    runId,
    { updatedAt: now },
    undefined,
    eq(document.type, workflowRunDocumentType),
  );

  for (const entry of runProperties(run)) {
    await store.db
      .insert(property)
      .values({
        id: createId("property"),
        documentId: runId,
        key: entry.key,
        value: entry.value,
        type: entry.type,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: [property.documentId, property.key],
        set: { value: entry.value, type: entry.type, updatedAt: now },
      });
  }
  propertyKeysChanged(store.spaceId);
}

async function persistRunToDocument(
  store: SpaceStore,
  runId: string,
  run: RunState,
): Promise<void> {
  try {
    await store.tx((tx) => writeRunToDocument(tx, runId, run));
  } catch (error) {
    appLogger.warn("Failed to persist workflow run document", { runId, error });
  }
}

const pendingWrites = new Set<Promise<void>>();
const writeChains = new Map<string, Promise<void>>();

function trackWrite(write: Promise<void>): void {
  pendingWrites.add(write);
  void write.finally(() => pendingWrites.delete(write));
}

/** Run `work` after every write already queued for the run. */
function enqueueWrite(runId: string, work: () => Promise<void>): void {
  const previous = writeChains.get(runId) ?? Promise.resolve();
  const write = previous.then(work);
  writeChains.set(runId, write);
  const tracked = write.finally(() => {
    if (writeChains.get(runId) === write) writeChains.delete(runId);
  });
  trackWrite(tracked);
}

function persistNow(platform: Platform, runId: string, run: RunState): void {
  enqueueWrite(runId, async () =>
    persistRunToDocument(await openSpaceStore(platform, run.spaceId), runId, run),
  );
}

type RunLogPoint = {
  ts: number;
  type: "workflow.log";
  fields: { level: "info" | "error"; message: string; runId: string };
};

const pendingLogs = new Map<string, RunLogPoint[]>();
const logFlushTimers = new Map<string, ReturnType<typeof setTimeout>>();

function logFlushLines(): number {
  return positiveIntSetting(
    "VEKTOR_WORKFLOW_LOG_FLUSH_LINES",
    config().WORKFLOW_LOG_FLUSH_LINES,
    500,
  );
}

async function writeRunLogLines(
  platform: Platform,
  spaceId: string,
  runId: string,
  lines: RunLogPoint[],
): Promise<void> {
  const store = await openSpaceStore(platform, spaceId);
  const batch = logFlushLines();
  for (let start = 0; start < lines.length; start += batch) {
    await ingestPoints(
      store,
      workflowRunSeriesName(runId),
      lines.slice(start, start + batch),
    );
  }
}

/** Queue whatever lines are pending behind the run's other writes. */
function flushRunLogs(platform: Platform, runId: string, run: RunState): void {
  clearTimeout(logFlushTimers.get(runId));
  logFlushTimers.delete(runId);
  const lines = pendingLogs.get(runId);
  if (!lines) return;
  pendingLogs.delete(runId);
  enqueueWrite(runId, () =>
    writeRunLogLines(platform, run.spaceId, runId, lines).catch((error) => {
      appLogger.warn("Failed to write workflow run logs", { runId, error });
    }),
  );
}

function emitRunChanged(runId: string, run: RunState): void {
  const data = {
    kind: "workflow_run_changed",
    runId,
    documentId: run.documentId,
    status: run.status,
  };
  sendSyncEvent(
    run.spaceId,
    { topic: realtimeTopics.workflowRun(runId), data },
    { topic: realtimeTopics.workflowRuns, data },
  );
}

const recoveredSpaces = new Set<string>();
const recoveryPromises = new Map<string, Promise<void>>();

const RUN_LIST_RECOVERY_PAGE_SIZE = 200;

// Cursor encodes the (createdAt, id) position of the last returned run.
function encodeRunListCursor(createdAt: Date, id: string): string {
  return Buffer.from(JSON.stringify({ t: createdAt.getTime(), id })).toString(
    "base64url",
  );
}

function decodeRunListCursor(cursor: string): { createdAt: Date; id: string } | null {
  try {
    const { t, id } = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (typeof t !== "number" || typeof id !== "string") return null;
    return { createdAt: new Date(t), id };
  } catch {
    return null;
  }
}

async function listStoredRuns(
  store: SpaceStore,
  options?: { documentId?: string | null; cursor?: string | null; limit?: number },
): Promise<{ runs: Array<{ runId: string; run: RunState }>; nextCursor: string | null }> {
  const spaceId = store.spaceId;
  const conditions = [eq(document.type, workflowRunDocumentType)];
  if (options?.documentId) conditions.push(eq(document.parentId, options.documentId));

  const pos = options?.cursor ? decodeRunListCursor(options.cursor) : null;
  if (pos) {
    const seek = or(
      lt(document.createdAt, pos.createdAt),
      and(sql`${document.createdAt} = ${pos.createdAt}`, lt(document.id, pos.id)),
    );
    if (seek) conditions.push(seek);
  }

  const limit = options?.limit ?? 50;
  const fetchLimit = limit + 1;
  const rows = await many(
    store.db
      .select({ id: document.id, createdAt: document.createdAt })
      .from(document)
      .where(and(...conditions))
      .orderBy(desc(document.createdAt), desc(document.id))
      .limit(fetchLimit),
  );

  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;
  const lastRow = pageRows[pageRows.length - 1];
  const nextCursor =
    hasMore && lastRow ? encodeRunListCursor(lastRow.createdAt, lastRow.id) : null;

  const runs = await Promise.all(
    pageRows.map(async ({ id }) => {
      const doc = await getDocument(store, id);
      const run = doc ? deserializeRun(id, doc) : undefined;
      return run ? { runId: id, run: { ...run, spaceId } } : undefined;
    }),
  );
  return {
    runs: runs.filter((entry): entry is { runId: string; run: RunState } =>
      Boolean(entry),
    ),
    nextCursor,
  };
}

function applyRecovery(run: RunState, recoveredAt: Date): void {
  run.status = "failed";
  run.error = RUN_STORE_RECOVERY_ERROR;
  run.completedAt = recoveredAt;
}

async function recoverSpace(store: SpaceStore): Promise<void> {
  const { spaceId } = store;
  try {
    const recoveredAt = new Date();
    let cursor: string | null | undefined;
    do {
      const { runs, nextCursor } = await listStoredRuns(store, {
        cursor,
        limit: RUN_LIST_RECOVERY_PAGE_SIZE,
      });
      for (const { runId, run } of runs) {
        if (
          activeRuns.has(runId) ||
          (run.status !== "pending" && run.status !== "running")
        ) {
          continue;
        }
        applyRecovery(run, recoveredAt);
        await persistRunToDocument(store, runId, run);
      }
      cursor = nextCursor;
    } while (cursor);
    recoveredSpaces.add(spaceId);
  } catch (error) {
    appLogger.warn("Failed to recover workflow run documents", { spaceId, error });
  } finally {
    recoveryPromises.delete(spaceId);
  }
}

/** Repair interrupted script runs for a space once, before serving reads. */
export async function ensureSpaceRecovered(store: SpaceStore): Promise<void> {
  const { spaceId } = store;
  if (recoveredSpaces.has(spaceId)) return;
  let promise = recoveryPromises.get(spaceId);
  if (!promise) {
    promise = recoverSpace(store);
    recoveryPromises.set(spaceId, promise);
  }
  await promise;
}

export async function createRun(
  store: SpaceStore,
  documentId: string,
  createdBy: string,
  initiatedByUserId: string | null = null,
  sourceExtensionId: string | null = null,
  runtimeInputs: Record<string, unknown> = {},
): Promise<string> {
  const { spaceId } = store;
  const runId = createId("document");
  const now = new Date();
  const run: RunState = {
    status: "pending",
    spaceId,
    documentId,
    initiatedByUserId,
    sourceExtensionId,
    runtimeInputs: summarizeRecord(runtimeInputs),
    resultArtifactPath: null,
    error: null,
    startedAt: null,
    completedAt: null,
    createdAt: now,
  };
  await store.tx(async (tx) => {
    await assertDocumentCanParent(tx, documentId, workflowRunDocumentType);
    await tx.db.insert(document).values({
      id: runId,
      slug: `workflow-run-${runId.slice("doc_".length)}`,
      type: workflowRunDocumentType,
      archived: true,
      readonly: true,
      content: "",
      currentRev: 0,
      publishedRev: null,
      // `changeSeq` is set by `writeRunToDocument` below, in this transaction.
      parentId: documentId,
      createdAt: now,
      updatedAt: now,
      createdBy,
    });
    await writeRunToDocument(tx, runId, run);
    await declareSeries(tx, {
      name: workflowRunSeriesName(runId),
      kind: "log",
      documentId: runId,
      retentionDays: positiveIntSetting(
        "VEKTOR_WORKFLOW_LOG_RETENTION_DAYS",
        config().WORKFLOW_LOG_RETENTION_DAYS,
        30,
      ),
      createdBy,
    });
  });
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
  // "cancelled" is the truth about why a run ended, and the executor reports the
  // cancellation to itself as an error — so never let that overwrite it.
  if (run.status === "cancelled" && status === "failed") return;
  run.status = status;
  if (status === "running" && !run.startedAt) run.startedAt = new Date();
  persistNow(platform, runId, run);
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
  persistNow(platform, runId, run);
  emitRunChanged(runId, run);
}

/** Buffer a log line; lines reach the run's series by count, by interval, and on finish. */
export function appendRunLog(
  platform: Platform,
  runId: string,
  message: string,
  level: "info" | "error" = "info",
): void {
  const run = activeRuns.get(runId);
  if (!run) return;
  const lines = pendingLogs.get(runId) ?? [];
  lines.push({
    ts: Date.now(),
    type: "workflow.log",
    fields: { level, message: summarizeString(message), runId },
  });
  pendingLogs.set(runId, lines);
  if (lines.length >= logFlushLines()) {
    flushRunLogs(platform, runId, run);
  } else if (!logFlushTimers.has(runId)) {
    const flushMs = positiveIntSetting(
      "VEKTOR_WORKFLOW_LOG_FLUSH_MS",
      config().WORKFLOW_LOG_FLUSH_MS,
      1000,
    );
    logFlushTimers.set(
      runId,
      setTimeout(() => flushRunLogs(platform, runId, run), flushMs),
    );
  }
}

export async function writeRunResult(
  platform: Platform,
  runId: string,
  output: Record<string, unknown>,
): Promise<void> {
  const run = activeRuns.get(runId);
  if (!run) return;
  const artifact = await writeWorkflowArtifact(
    platform,
    run.spaceId,
    runId,
    "result",
    output,
  );
  run.resultArtifactPath = artifact.key;
  persistNow(platform, runId, run);
  emitRunChanged(runId, run);
}

/** Wait until every buffered log line is in the run's series. */
export async function drainRunLogs(platform: Platform, runId: string): Promise<void> {
  const run = activeRuns.get(runId);
  if (!run) return;
  flushRunLogs(platform, runId, run);
  await writeChains.get(runId);
}

export async function finalizeRun(platform: Platform, runId: string): Promise<void> {
  const run = activeRuns.get(runId);
  if (!run) return;
  // Before the terminal status shows, so a reader that sees it sees every line.
  await drainRunLogs(platform, runId);
  if (run.status === "pending" || run.status === "running") run.status = "completed";
  run.completedAt ??= new Date();
  flushRunLogs(platform, runId, run);
  persistNow(platform, runId, run);
  emitRunChanged(runId, run);
  await writeChains.get(runId);
  activeRuns.delete(runId);
  settledRuns.dispatchEvent(new Event(runId));
}

export async function cancelRun(platform: Platform, runId: string): Promise<void> {
  const run = activeRuns.get(runId);
  if (!run || (run.status !== "pending" && run.status !== "running")) return;
  run.status = "cancelled";
  run.completedAt = new Date();
  persistNow(platform, runId, run);
  emitRunChanged(runId, run);

  // With an executor attached, cancelling is a request, not a teardown: the
  // script still has to unwind, and the logs its `finally` blocks produce are
  // often the most interesting part of a cancelled run. Tearing the run state
  // down here would drop them, so the executor finishes and finalizes.
  if (run.abort) {
    run.abort();
    return;
  }

  // Nothing is executing this run (it never started), so nobody else will
  // finish it.
  flushRunLogs(platform, runId, run);
  await writeChains.get(runId);
  activeRuns.delete(runId);
  settledRuns.dispatchEvent(new Event(runId));
}

export async function getRunForRead(
  store: SpaceStore,
  runId: string,
): Promise<RunState | undefined> {
  const { spaceId } = store;
  const active = activeRuns.get(runId);
  if (active && active.spaceId === spaceId) return active;
  const doc = await getDocument(store, runId);
  const run = doc ? deserializeRun(runId, doc) : undefined;
  return run ? { ...run, spaceId } : undefined;
}

/**
 * Cursor-paginated run history for a space, newest first. Each page is fetched
 * with a bounded, indexed query — never the whole run history — so cost stays
 * flat regardless of how many runs a workflow has accumulated over time.
 */
export async function listRuns(
  store: SpaceStore,
  options?: {
    sourceExtensionId?: string | null;
    documentId?: string | null;
    cursor?: string | null;
    limit?: number;
  },
): Promise<{ runs: Array<{ runId: string; run: RunState }>; nextCursor: string | null }> {
  const { spaceId } = store;
  const { runs: stored, nextCursor } = await listStoredRuns(store, {
    documentId: options?.documentId,
    cursor: options?.cursor,
    limit: options?.limit,
  });
  // Overlay in-memory state for runs whose latest status/fields haven't been
  // flushed to the document store yet (writes are chained, not awaited, on
  // every transition).
  const merged = stored.map(({ runId, run }) => {
    const active = activeRuns.get(runId);
    return active && active.spaceId === spaceId ? { runId, run: active } : { runId, run };
  });
  const filtered = options?.sourceExtensionId
    ? merged.filter(({ run }) => run.sourceExtensionId === options.sourceExtensionId)
    : merged;
  return { runs: filtered, nextCursor };
}

/** Newest run for a document — a bounded lookup, not a full history scan. */
export async function getLatestRunIdForDoc(
  store: SpaceStore,
  documentId: string,
): Promise<string | undefined> {
  const { spaceId } = store;
  const { runs } = await listStoredRuns(store, { documentId, limit: 1 });
  let latestId = runs[0]?.runId;
  let latestCreatedAt = runs[0]?.run.createdAt;
  for (const [runId, run] of activeRuns) {
    if (run.spaceId !== spaceId || run.documentId !== documentId) continue;
    if (!latestCreatedAt || run.createdAt > latestCreatedAt) {
      latestId = runId;
      latestCreatedAt = run.createdAt;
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
  for (const timer of logFlushTimers.values()) clearTimeout(timer);
  logFlushTimers.clear();
  pendingLogs.clear();
  recoveredSpaces.clear();
  recoveryPromises.clear();
  writeChains.clear();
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
    const runs = await many(
      store.db
        .select({ id: document.id })
        .from(document)
        .where(eq(document.type, workflowRunDocumentType)),
    );
    for (const { id } of runs) await deleteDocument(store, id);
  } catch (error) {
    appLogger.warn("Failed to clear workflow run documents for tests", {
      spaceId,
      error,
    });
  }
}
