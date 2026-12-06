import * as Y from "yjs";
import type { CollaborationContentFormat } from "#documents/serialization.ts";
import type {
  SerializationRequest,
  SerializationResponse,
} from "#documents/serializationWorker.ts";
import { appLogger } from "#observability/logger.ts";
import type { DocSerializer } from "#platform/platform.ts";

const POOL_SIZE = 2;
const REQUEST_TIMEOUT_MS = 60_000;

interface Pending {
  resolve: (response: SerializationResponse) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  workerEntry: PoolWorker;
}

interface PoolWorker {
  worker: Worker;
  inFlight: number;
}

let workers: PoolWorker[] | null = null;
let nextRequestId = 1;
let roundRobin = 0;
const pending = new Map<number, Pending>();

function settlePending(id: number): Pending | undefined {
  const waiter = pending.get(id);
  if (!waiter) return undefined;
  pending.delete(id);
  clearTimeout(waiter.timer);
  waiter.workerEntry.inFlight = Math.max(0, waiter.workerEntry.inFlight - 1);
  return waiter;
}

function failWorkerRequests(entry: PoolWorker, reason: string): void {
  for (const [id, waiter] of [...pending]) {
    if (waiter.workerEntry === entry) {
      settlePending(id)?.reject(new Error(reason));
    }
  }
}

let workerSpecPromise: Promise<string | URL> | null = null;

function resolveWorkerSpec(): Promise<string | URL> {
  if (workerSpecPromise) return workerSpecPromise;
  workerSpecPromise = import.meta.url.includes("$bunfs")
    ? import("./serializationWorkerEmbed.ts").then((m) => m.serializationWorkerPath)
    : Promise.resolve(new URL("../../documents/serializationWorker.ts", import.meta.url));
  return workerSpecPromise;
}

function spawnWorker(spec: string | URL): PoolWorker {
  try {
    const worker = new Worker(spec, { type: "module" });
    const entry: PoolWorker = { worker, inFlight: 0 };

    worker.addEventListener("message", (event: MessageEvent<SerializationResponse>) => {
      settlePending(event.data.id)?.resolve(event.data);
    });

    worker.addEventListener("error", (event) => {
      appLogger.warn("Serialization worker errored; dropping it from the pool", {
        message: event.message,
      });
      workers = workers?.filter((w) => w !== entry) ?? null;
      failWorkerRequests(entry, "serialization worker crashed");
    });

    return entry;
  } catch (error) {
    throw new Error("Failed to spawn a serialization worker", { cause: error });
  }
}

async function buildPool(): Promise<PoolWorker[]> {
  const spec = await resolveWorkerSpec();
  const spawned: PoolWorker[] = [];
  try {
    for (let i = 0; i < POOL_SIZE; i++) spawned.push(spawnWorker(spec));
  } catch (error) {
    for (const entry of spawned) entry.worker.terminate();
    throw error;
  }
  workers = spawned;
  return workers;
}

let poolPromise: Promise<PoolWorker[]> | null = null;

function ensurePool(): Promise<PoolWorker[]> {
  if (workers && workers.length > 0) return Promise.resolve(workers);
  poolPromise ??= buildPool().finally(() => {
    poolPromise = null;
  });
  return poolPromise;
}

function pickWorker(pool: PoolWorker[]): PoolWorker {
  const idle = pool.find((w) => w.inFlight === 0);
  if (idle) return idle;
  const chosen = pool[roundRobin % pool.length] as PoolWorker;
  roundRobin++;
  return chosen;
}

type WithoutId<T> = T extends unknown ? Omit<T, "id"> : never;

async function dispatch(
  request: WithoutId<SerializationRequest>,
): Promise<SerializationResponse> {
  const pool = await ensurePool();

  const entry = pickWorker(pool);
  const id = nextRequestId++;
  entry.inFlight++;

  return new Promise<SerializationResponse>((resolve, reject) => {
    const timer = setTimeout(() => {
      settlePending(id)?.reject(new Error("serialization worker timed out"));
    }, REQUEST_TIMEOUT_MS);
    timer.unref?.();
    pending.set(id, { resolve, reject, timer, workerEntry: entry });
    try {
      entry.worker.postMessage({ ...request, id } as SerializationRequest);
    } catch (error) {
      settlePending(id)?.reject(
        error instanceof Error ? error : new Error(String(error)),
      );
    }
  });
}

async function serializeDocContent(
  format: CollaborationContentFormat,
  doc: Y.Doc,
  options?: { sanitize?: boolean },
): Promise<string> {
  const response = await dispatch({
    op: "serialize",
    format,
    update: Y.encodeStateAsUpdate(doc),
    sanitize: options?.sanitize,
  }).catch((error) => {
    throw new Error("Serializing a document failed", { cause: error });
  });
  if (response.ok && "content" in response) return response.content;
  throw new Error("Serializing a document failed", {
    cause: new Error(response.ok ? "unexpected worker response" : response.error),
  });
}

async function deserializeDocContent(
  format: CollaborationContentFormat,
  content: string,
): Promise<Y.Doc> {
  const response = await dispatch({ op: "deserialize", format, content }).catch(
    (error) => {
      throw new Error("Deserializing a document failed", { cause: error });
    },
  );
  if (response.ok && "update" in response) {
    const doc = new Y.Doc();
    Y.applyUpdate(doc, response.update);
    return doc;
  }
  throw new Error("Deserializing a document failed", {
    cause: new Error(response.ok ? "unexpected worker response" : response.error),
  });
}

export const poolDocSerializer: DocSerializer = {
  serialize: serializeDocContent,
  deserialize: deserializeDocContent,
};

export function stopSerializationPool(): void {
  for (const entry of workers ?? []) {
    entry.worker.terminate();
  }
  workers = null;
  for (const [, waiter] of pending) {
    waiter.reject(new Error("serialization pool stopped"));
  }
  pending.clear();
}
