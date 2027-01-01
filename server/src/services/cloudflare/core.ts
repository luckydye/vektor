import { env } from "cloudflare:workers";
import { AsyncLocalStorage } from "node:async_hooks";
import {
  initSync,
  isSafeUploadPath,
  deserializeDoc as readDoc,
  uploadKeyFromUrl,
  type CoreBody as WasmBody,
  CorePlatform as WasmPlatform,
  type CoreSpace as WasmSpace,
  serializeDoc as writeDoc,
} from "#core/wasm/core.js";
import coreModule from "#core/wasm/core_bg.wasm";
import { bucketFolder } from "./bucket.ts";
import { EMBEDDING_MODEL, embed } from "./embeddings.ts";
import type { ObjectSql } from "./objectSql.ts";

/** Takes the place of the native addon: `#core/native/addon.ts` resolves here on Workers. */
export { isSafeUploadPath, uploadKeyFromUrl };

initSync({ module: coreModule });

type BodySource = () => Promise<Buffer | null>;

/** The core of whatever is running: a space's own object, or a Worker, which holds no space. */
export interface RunningCore {
  spaceId: string | null;
  platform: WasmPlatform;
  /** Whether the object's database has a space in it yet. */
  holdsSpace(): boolean;
  wakeAt(time: Date): void;
  /** Looks after the open connections; what a space does by itself reaches them without any message. */
  tick(): void;
}

const runningCore = new AsyncLocalStorage<RunningCore>();

export function currentCore(): RunningCore {
  const core = runningCore.getStore();
  if (!core) throw new Error("The core was used outside of a request");
  return core;
}

export function withCore<T>(core: RunningCore, run: () => T): T {
  return runningCore.run(core, run);
}

let deliver: ((payload: string) => void) | undefined;

export function openCore(
  sql: ObjectSql | undefined,
  owner: () => RunningCore,
): WasmPlatform {
  return WasmPlatform.open(
    sql,
    bucketFolder(env.FILES, "blobs/"),
    bucketFolder(env.FILES, "transforms/"),
    (payload: string) => {
      if (!deliver) throw new Error("The core changed something before it was connected");
      const send = deliver;
      withCore(owner(), () => send(payload));
    },
    EMBEDDING_MODEL,
    embed,
    process.env,
  );
}

function asBuffer(bytes: Uint8Array): Buffer {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function body(stream: WasmBody) {
  return {
    async next(): Promise<Buffer | null> {
      const chunk = await stream.next();
      return chunk ? asBuffer(chunk) : null;
    },
    close: () => stream.close(),
  };
}

function ownSpace(space: WasmSpace) {
  return {
    read: async () => (await space.read()) ?? null,
    update: async (name: string, slug: string, preferences?: string) =>
      (await space.update(name, slug, preferences)) ?? null,
    invoke: (method: string, args?: string) => space.invoke(method, args),
    txInvoke: (id: number, method: string, args?: string) =>
      space.txInvoke(id, method, args),
    // The core calls back from its own task queue, which has lost the caller's async context.
    tx: (callback: (id: number) => Promise<void>) =>
      space.tx(AsyncLocalStorage.bind(callback)),
    storeUpload: (
      name: string,
      referenceId: string | null | undefined,
      mimeType: string | null | undefined,
      source: BodySource,
      limits?: string,
    ) =>
      space.storeUpload(
        name,
        referenceId ?? undefined,
        mimeType ?? undefined,
        source,
        limits,
      ),
  };
}

/** A space in another object; transactions and uploads only work inside the space's own. */
function otherSpace(
  spaceId: string,
  actor: string | undefined,
  limits: string | undefined,
) {
  const object = env.SPACES.getByName(spaceId);
  return {
    read: () => object.readSpace(),
    update: (name: string, slug: string, preferences?: string) =>
      object.updateSpace(actor, name, slug, preferences),
    invoke: (method: string, args?: string) =>
      object.invokeCore(actor, method, args, limits),
  };
}

function jobCacheKey(scope: string, key: string): string {
  return `job-cache/${scope}/${key}`;
}

const platform = {
  async space(spaceId: string, actor?: string, limits?: string) {
    const running = currentCore();
    if (running.spaceId !== spaceId) return otherSpace(spaceId, actor, limits);
    if (!running.holdsSpace())
      throw new Error(`not found: Space database not found: ${spaceId}`);
    return ownSpace(await running.platform.space(spaceId, actor, limits));
  },

  createSpaceId: () => currentCore().platform.createSpaceId(),

  createSpace: (
    spaceId: string,
    name: string,
    slug: string,
    _location: string,
    actor: string,
    preferences?: string,
    limits?: string,
  ) => env.SPACES.getByName(spaceId).createSpace(name, slug, actor, preferences, limits),

  embedQuery: async (query: string) =>
    (await currentCore().platform.embedQuery(query)) ?? null,

  blobPut: (store: string, spaceId: string, key: string, data: Buffer) =>
    currentCore().platform.blobPut(store, spaceId, key, data),
  blobPutConditional: async (
    store: string,
    spaceId: string,
    key: string,
    data: Buffer,
    ifMatch?: string,
  ) =>
    (await currentCore().platform.blobPutConditional(
      store,
      spaceId,
      key,
      data,
      ifMatch,
    )) ?? null,
  blobPutHashed: (store: string, spaceId: string, ext: string, source: BodySource) =>
    currentCore().platform.blobPutHashed(store, spaceId, ext, source),
  blobPutStream: (store: string, spaceId: string, key: string, source: BodySource) =>
    currentCore().platform.blobPutStream(store, spaceId, key, source),
  blobRead: async (store: string, spaceId: string, key: string) => {
    const data = await currentCore().platform.blobRead(store, spaceId, key);
    return data ? asBuffer(data) : null;
  },
  blobReadStream: async (
    store: string,
    spaceId: string,
    key: string,
    start?: number,
    end?: number,
  ) => {
    const stream = await currentCore().platform.blobReadStream(
      store,
      spaceId,
      key,
      start,
      end,
    );
    return stream ? body(stream) : null;
  },
  blobStat: async (store: string, spaceId: string, key: string) =>
    (await currentCore().platform.blobStat(store, spaceId, key)) ?? null,
  blobDelete: (store: string, spaceId: string, key: string) =>
    currentCore().platform.blobDelete(store, spaceId, key),
  blobDeleteAll: (store: string, spaceId: string) =>
    currentCore().platform.blobDeleteAll(store, spaceId),
  blobList: (
    store: string,
    spaceId: string,
    prefix?: string,
    cursor?: string,
    limit?: number,
  ) => currentCore().platform.blobList(store, spaceId, prefix, cursor, limit),
  blobRedirectUrl: async (store: string, spaceId: string, key: string) =>
    (await currentCore().platform.blobRedirectUrl(store, spaceId, key)) ?? null,

  // Nothing evicts these; the bucket lets them expire.
  async jobCacheRead(scope: string, key: string) {
    const entry = await env.FILES.get(jobCacheKey(scope, key));
    return entry && Buffer.from(await entry.arrayBuffer());
  },
  async jobCacheWrite(scope: string, key: string, entry: Buffer) {
    await env.FILES.put(jobCacheKey(scope, key), entry);
  },
  jobCacheDelete: (scope: string, key: string) =>
    env.FILES.delete(jobCacheKey(scope, key)),
};

export const CorePlatform = {
  async open(_locate: unknown, onChange: (payload: string) => void) {
    deliver = onChange;
    return platform;
  },
};

export async function serializeDoc(
  format: string,
  update: Buffer,
  sanitize?: boolean,
): Promise<string> {
  return writeDoc(format, update, sanitize);
}

export async function deserializeDoc(format: string, content: string): Promise<Buffer> {
  return asBuffer(readDoc(format, content));
}
