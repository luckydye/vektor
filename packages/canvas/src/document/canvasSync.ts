import { EXTENSION_STATE_ID, objectDeleted, objectRefs } from "./format/object.ts";
import {
  type BBox,
  decodeCursorPayload,
  decodeObjectPayload,
  encodeObjectRecord,
  type ObjectRecord,
  RecordKind,
  recordPayload,
} from "./format/records.ts";
import { streamRecords } from "./format/stream.ts";
import { type CanvasObjectStore, createCanvasObjectStore } from "./objectStore.ts";

export interface CanvasJoined {
  epoch: string;
  seq: number;
  bounds: BBox;
}

export interface CanvasTransport {
  join(handlers: {
    joined(payload: CanvasJoined): void;
    ops(opId: string, records: Uint8Array[], source: "user" | "ai"): void;
    flushed(payload: { seq: number; bounds: BBox }): void;
    reload(payload: { epoch: string; seq: number }): void;
    error(error: Error): void;
  }): { send(epoch: string, opId: string, records: Uint8Array[]): void; leave(): void };
  load(query: {
    views?: BBox[];
    ids?: string[];
    since?: number;
    epoch?: string;
  }): Promise<ReadableStream<Uint8Array>>;
  outbox(): CanvasOutbox | null;
}

/** Durable storage for sent frames until the server has persisted them. */
export interface CanvasOutbox {
  put(opId: string, records: Uint8Array[]): void;
  remove(opId: string): void;
  /** Frames left behind by closed tabs or earlier visits, oldest first. */
  adopt(): Promise<{ opId: string; records: Uint8Array[]; remove(): void }[]>;
  release(): void;
}

export class CanvasCatchUpRefused extends Error {}

/** A region this many viewports wide is loaded once less than {@link COVERED_SPAN} is. */
const REGION_SPAN = 2;
const COVERED_SPAN = 1.2;
const EVICTION_SPAN = 3;
/** Smaller canvases stay in memory whole, so that zooming back out loads nothing. */
const EVICTION_THRESHOLD = 5000;

function intersects(a: BBox, b: BBox): boolean {
  return a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1];
}

function contains(outer: BBox, inner: BBox): boolean {
  return (
    outer[0] <= inner[0] &&
    outer[1] <= inner[1] &&
    outer[2] >= inner[2] &&
    outer[3] >= inner[3]
  );
}

function expand(rect: BBox, factor: number): BBox {
  const dx = ((rect[2] - rect[0]) * (factor - 1)) / 2;
  const dy = ((rect[3] - rect[1]) * (factor - 1)) / 2;
  return [rect[0] - dx, rect[1] - dy, rect[2] + dx, rect[3] + dy];
}

function subtract(rect: BBox, hole: BBox): BBox[] {
  if (!intersects(rect, hole)) return [rect];
  const pieces: BBox[] = [];
  if (hole[1] > rect[1]) pieces.push([rect[0], rect[1], rect[2], hole[1]]);
  if (hole[3] < rect[3]) pieces.push([rect[0], hole[3], rect[2], rect[3]]);
  const top = Math.max(rect[1], hole[1]);
  const bottom = Math.min(rect[3], hole[3]);
  if (hole[0] > rect[0]) pieces.push([rect[0], top, hole[0], bottom]);
  if (hole[2] < rect[2]) pieces.push([hole[2], top, rect[2], bottom]);
  return pieces.filter((piece) => piece[2] > piece[0] && piece[3] > piece[1]);
}

function intersection(a: BBox, b: BBox): BBox | null {
  const box: BBox = [
    Math.max(a[0], b[0]),
    Math.max(a[1], b[1]),
    Math.min(a[2], b[2]),
    Math.min(a[3], b[3]),
  ];
  return box[2] > box[0] && box[3] > box[1] ? box : null;
}

interface SentRecord {
  record: ObjectRecord;
  bytes: Uint8Array;
  seq: number | null;
}

interface SentFrame {
  opId: string;
  records: SentRecord[];
  remove(): void;
}

interface CanvasSyncOptions {
  transport: CanvasTransport;
  store: CanvasObjectStore;
  pinned(): ReadonlySet<string>;
  bounds(id: string): BBox | null;
  onBounds(bounds: BBox): void;
  onReload(): void;
  onError(error: Error): void;
}

export type CanvasSync = ReturnType<typeof createCanvasSync>;

export function createCanvasSync(options: CanvasSyncOptions) {
  const { transport, store } = options;
  const outbox = transport.outbox();
  let epoch: string | null = null;
  let receivedSeq = 0;
  let viewport: BBox | null = null;
  let loadedRects: BBox[] = [];
  let requestCounter = 0;
  const outstanding = new Set<number>();
  let kept: {
    record: ObjectRecord;
    source: "user" | "ai";
    waiting: Set<number>;
  }[] = [];
  const partial = new Set<string>();
  let resend: SentFrame[] = [];
  const bodyResend = new Map<string, number>();
  const lastSummary = new Map<string, { seq: number; bbox: BBox }>();
  let joinedOnce = false;
  let destroyed = false;
  let left = false;

  /** Frames adopted from the outbox go first; they are older than this session. */
  const restored: Promise<ObjectRecord[]> = (
    outbox ? outbox.adopt() : Promise.resolve([])
  ).then(
    (adopted) => {
      const frames: SentFrame[] = adopted.map((frame) => ({
        opId: frame.opId,
        records: frame.records.map((bytes) => ({
          record: decodeObjectPayload(recordPayload(bytes)),
          bytes,
          seq: null,
        })),
        remove: frame.remove,
      }));
      resend.unshift(...frames);
      return frames.flatMap((frame) => frame.records.map((sent) => sent.record));
    },
    (error: Error) => {
      options.onError(error);
      return [];
    },
  );

  const room = transport.join({
    joined: (payload) => void onJoined(payload).catch(options.onError),
    ops: onOps,
    flushed: onFlushed,
    reload: (payload) => void onReload(payload).catch(options.onError),
    error: options.onError,
  });

  function held(id: string): boolean {
    return store.objects.has(id);
  }

  function inRegion(bbox: BBox): boolean {
    return loadedRects.some((rect) => intersects(rect, bbox));
  }

  function noteSummary(record: ObjectRecord): void {
    const last = lastSummary.get(record.id);
    if (!last || record.seq >= last.seq)
      lastSummary.set(record.id, { seq: record.seq, bbox: record.bbox });
  }

  async function onJoined(payload: CanvasJoined): Promise<void> {
    const adopted = await restored;
    if (destroyed) {
      epoch = payload.epoch;
      resendAll();
      return;
    }
    options.onBounds(payload.bounds);
    if (!joinedOnce) {
      joinedOnce = true;
      epoch = payload.epoch;
      receivedSeq = payload.seq;
      if (viewport) setViewport(viewport);
      void request({ ids: [EXTENSION_STATE_ID] }).catch(options.onError);
      resendAll();
      if (adopted.length > 0) void showAdopted(adopted).catch(options.onError);
      return;
    }
    try {
      await consume(
        await transport.load({ since: receivedSeq, epoch: epoch as string }),
        "live",
      );
    } catch (error) {
      if (!(error instanceof CanvasCatchUpRefused)) throw error;
      await resync(payload.epoch);
    }
    epoch = payload.epoch;
    receivedSeq = Math.max(receivedSeq, payload.seq);
    resendAll();
  }

  async function resync(nextEpoch: string): Promise<void> {
    epoch = nextEpoch;
    const ids = [...store.objects.keys()];
    await request({ ids, views: loadedRects });
  }

  /**
   * Adopted edits are older than anything this session writes; loading their
   * objects first and applying them on top advances the local clock past
   * them, so later edits still win.
   */
  async function showAdopted(records: ObjectRecord[]): Promise<void> {
    try {
      await request({ ids: [...new Set(records.map((record) => record.id))] });
    } finally {
      store.applyRemote(records);
    }
  }

  function leaveWhenDrained(): void {
    if (destroyed && resend.length === 0 && !left) {
      left = true;
      room.leave();
      outbox?.release();
    }
  }

  function dropSettledFrames(): void {
    resend = resend.filter((frame) => {
      if (frame.records.length > 0) return true;
      frame.remove();
      return false;
    });
    leaveWhenDrained();
  }

  function resendAll(): void {
    if (epoch === null) return;
    for (const frame of resend) {
      for (const sent of frame.records) sent.seq = null;
      room.send(
        epoch,
        frame.opId,
        frame.records.map((sent) => sent.bytes),
      );
    }
    const bodies = [...bodyResend.keys()].filter((id) => held(id));
    if (bodies.length > 0) {
      sendRecords(
        bodies.map((id) => {
          const object = store.objects.get(id);
          return { ...store.summaryRecord(id), body: object?.body ?? new Uint8Array(0) };
        }),
      );
    }
  }

  function onOps(opId: string, records: Uint8Array[], source: "user" | "ai"): void {
    const own = resend.find((frame) => frame.opId === opId);
    const decoded = records.map((bytes) => decodeObjectPayload(recordPayload(bytes)));
    for (const record of decoded) receivedSeq = Math.max(receivedSeq, record.seq);
    if (own) {
      const echoed = new Set(decoded.map((record) => record.id));
      own.records = own.records.filter((sent) => echoed.has(sent.record.id));
      for (const sent of own.records) {
        sent.seq = decoded.find((record) => record.id === sent.record.id)?.seq ?? null;
      }
      dropSettledFrames();
    }
    if (destroyed) return;
    applyLive(decoded, source);
    if (own) for (const record of decoded) correctOnEcho(record);
  }

  function applyLive(records: ObjectRecord[], source: "user" | "ai"): void {
    const apply: ObjectRecord[] = [];
    const fetch: string[] = [];
    for (const record of records) {
      noteSummary(record);
      if (record.body.length > 0)
        bodyResend.set(record.id, Math.max(bodyResend.get(record.id) ?? 0, record.seq));
      if (held(record.id)) {
        apply.push(record);
        continue;
      }
      const relevant =
        record.refs.some((ref) => held(ref)) ||
        (!record.deleted && inRegion(record.bbox));
      if (relevant && record.full) {
        apply.push(record);
        continue;
      }
      if (relevant) {
        fetch.push(record.id);
        kept.push({
          record,
          source,
          waiting: new Set([...outstanding, requestCounter + 1]),
        });
        continue;
      }
      if (outstanding.size > 0)
        kept.push({ record, source, waiting: new Set(outstanding) });
    }
    if (apply.length > 0) store.applyRemote(apply, source);
    if (fetch.length > 0) void request({ ids: fetch }).catch(options.onError);
  }

  function correctOnEcho(record: ObjectRecord): void {
    const later = resend.some((frame) =>
      frame.records.some((sent) => sent.record.id === record.id && sent.seq === null),
    );
    if (later || !held(record.id)) return;
    const object = store.objects.get(record.id);
    if (!object) return;
    const bbox = options.bounds(record.id);
    const refs = objectRefs(object);
    const stale =
      (bbox !== null && !objectDeleted(object) && !contains(record.bbox, bbox)) ||
      refs.join("\u0000") !== record.refs.join("\u0000") ||
      objectDeleted(object) !== record.deleted;
    if (stale) sendRecords([store.summaryRecord(record.id)]);
  }

  function onFlushed(payload: { seq: number; bounds: BBox }): void {
    options.onBounds(payload.bounds);
    for (const frame of resend) {
      frame.records = frame.records.filter(
        (sent) => sent.seq === null || sent.seq > payload.seq,
      );
    }
    for (const [id, seq] of bodyResend) if (seq <= payload.seq) bodyResend.delete(id);
    dropSettledFrames();
  }

  /**
   * A revision restore replaces the server's canvas. Edits that were not yet
   * persisted are sent again on top of it rather than dropped.
   */
  async function onReload(payload: { epoch: string; seq: number }): Promise<void> {
    epoch = payload.epoch;
    receivedSeq = payload.seq;
    if (destroyed) {
      resendAll();
      return;
    }
    bodyResend.clear();
    kept = [];
    partial.clear();
    lastSummary.clear();
    loadedRects = [];
    store.clear();
    options.onReload();
    if (viewport) setViewport(viewport);
    void request({ ids: [EXTENSION_STATE_ID] }).catch(options.onError);
    resendAll();
  }

  function sendRecords(records: ObjectRecord[]): void {
    if (records.length === 0) return;
    const opId = crypto.randomUUID();
    const sent = records.map((record) => ({
      record,
      bytes: encodeObjectRecord(record),
      seq: null,
    }));
    resend.push({ opId, records: sent, remove: () => outbox?.remove(opId) });
    outbox?.put(
      opId,
      sent.map((entry) => entry.bytes),
    );
    for (const record of records) {
      if (record.body.length > 0) bodyResend.set(record.id, Number.POSITIVE_INFINITY);
    }
    if (epoch !== null)
      room.send(
        epoch,
        opId,
        sent.map((entry) => entry.bytes),
      );
  }

  async function consume(
    stream: ReadableStream<Uint8Array>,
    mode: "live" | "load",
  ): Promise<ObjectRecord[]> {
    const records: ObjectRecord[] = [];
    let cursor: string | null = null;
    for await (const raw of streamRecords(stream, { preamble: true })) {
      if (raw.kind === RecordKind.cursor) {
        cursor = decodeCursorPayload(raw.payload);
        continue;
      }
      if (raw.kind !== RecordKind.object) continue;
      records.push(decodeObjectPayload(raw.payload));
    }
    if (mode === "load" && cursor !== epoch) throw new CanvasEpochChanged();
    for (const record of records) noteSummary(record);
    if (mode === "live") {
      applyLive(records, "user");
      return records;
    }
    const gone = (record: ObjectRecord) =>
      record.deleted && record.groups.length === 0 && record.body.length === 0;
    const dropped = records.filter((record) => {
      const object = store.objects.get(record.id);
      return gone(record) && object !== undefined && !objectDeleted(object);
    });
    store.applyRemote(records.filter((record) => !gone(record)));
    if (dropped.length > 0) store.evict(dropped.map((record) => record.id));
    return records;
  }

  async function request(query: { views?: BBox[]; ids?: string[] }): Promise<void> {
    const id = ++requestCounter;
    outstanding.add(id);
    try {
      let records: ObjectRecord[] | null = null;
      for (let attempt = 0; records === null; attempt++) {
        try {
          records = await consume(await transport.load(query), "load");
        } catch (error) {
          if (!(error instanceof CanvasEpochChanged) || destroyed || attempt >= 2)
            throw error;
        }
      }
      markPartial(records, query);
      const now = kept.filter((entry) => held(entry.record.id));
      kept = kept.filter((entry) => !held(entry.record.id));
      if (now.length > 0) {
        const bySource = new Map<"user" | "ai", ObjectRecord[]>();
        for (const entry of now) {
          const records = bySource.get(entry.source) ?? [];
          records.push(entry.record);
          bySource.set(entry.source, records);
        }
        for (const [source, records] of bySource) store.applyRemote(records, source);
      }
    } finally {
      outstanding.delete(id);
      for (const entry of kept) entry.waiting.delete(id);
      kept = kept.filter((entry) => entry.waiting.size > 0);
    }
  }

  function markPartial(
    records: ObjectRecord[],
    query: { views?: BBox[]; ids?: string[] },
  ): void {
    const returned = new Set(records.map((record) => record.id));
    for (const record of records) {
      const matched =
        (!query.ids && !query.views) ||
        query.ids?.includes(record.id) ||
        query.views?.some((view) => intersects(view, record.bbox)) ||
        record.refs.some((ref) => returned.has(ref));
      if (matched) partial.delete(record.id);
      else partial.add(record.id);
    }
  }

  function missingIn(rect: BBox): BBox[] {
    let missing = [rect];
    for (const loaded of loadedRects)
      missing = missing.flatMap((piece) => subtract(piece, loaded));
    return missing;
  }

  async function ensureRegion(rect: BBox): Promise<void> {
    if (epoch === null) return;
    const views = missingIn(rect);
    if (views.length === 0) return;
    loadedRects = [...loadedRects.filter((loaded) => !contains(rect, loaded)), rect];
    await request({ views });
  }

  function setViewport(rect: BBox): void {
    viewport = rect;
    if (epoch === null) return;
    if (missingIn(expand(rect, COVERED_SPAN)).length > 0)
      void ensureRegion(expand(rect, REGION_SPAN)).catch(options.onError);
    if (store.objects.size > EVICTION_THRESHOLD) evict(expand(rect, EVICTION_SPAN));
  }

  function evict(limit: BBox): void {
    const keep = new Set([
      EXTENSION_STATE_ID,
      ...options.pinned(),
      ...store.undoIds(),
      ...store.editingBodies(),
    ]);
    const far = (id: string) => {
      if (keep.has(id)) return false;
      const bbox = lastSummary.get(id)?.bbox ?? options.bounds(id);
      return !bbox || !intersects(bbox, limit);
    };
    const neighbours = new Map<string, string[]>();
    for (const object of store.objects.values()) {
      for (const ref of objectRefs(object)) {
        if (!held(ref)) continue;
        neighbours.set(object.id, [...(neighbours.get(object.id) ?? []), ref]);
        neighbours.set(ref, [...(neighbours.get(ref) ?? []), object.id]);
      }
    }
    const visited = new Set<string>();
    const evicted: string[] = [];
    for (const id of store.objects.keys()) {
      if (visited.has(id)) continue;
      const group: string[] = [];
      const stack = [id];
      visited.add(id);
      while (stack.length > 0) {
        const next = stack.pop() as string;
        group.push(next);
        for (const other of neighbours.get(next) ?? []) {
          if (!visited.has(other)) {
            visited.add(other);
            stack.push(other);
          }
        }
      }
      if (group.every(far)) evicted.push(...group);
    }
    if (evicted.length === 0) return;
    store.evict(evicted);
    for (const id of evicted) {
      partial.delete(id);
      lastSummary.delete(id);
    }
    loadedRects = loadedRects.flatMap((loaded) => {
      const kept = intersection(loaded, limit);
      return kept ? [kept] : [];
    });
  }

  async function complete(ids: Iterable<string>): Promise<void> {
    const missing = [...ids].filter((id) => partial.has(id) || !held(id));
    if (missing.length > 0) await request({ ids: missing });
  }

  function loadAll(): Promise<void> {
    return request({});
  }

  function checkExtent(id: string, bbox: BBox): void {
    const last = lastSummary.get(id);
    if (!last || contains(last.bbox, bbox)) return;
    lastSummary.set(id, { seq: last.seq, bbox });
    sendRecords([store.summaryRecord(id)]);
  }

  /** Stops showing the canvas; unsaved edits keep syncing until persisted. */
  function destroy(): void {
    destroyed = true;
    kept = [];
    void restored.then(leaveWhenDrained);
  }

  return {
    send: sendRecords,
    setViewport,
    ensureRegion,
    complete,
    loadAll,
    checkExtent,
    isPartial: (id: string) => partial.has(id),
    destroy,
  };
}

/** Headless sync that replays any pending outbox records and leaves once drained. */
export function drainCanvasTransport(
  transport: CanvasTransport,
  onError: (error: Error) => void,
): void {
  const store = createCanvasObjectStore({
    bounds: () => null,
    send: (records) => sync.send(records),
  });
  const sync = createCanvasSync({
    transport,
    store,
    pinned: () => new Set(),
    bounds: () => null,
    onBounds: () => {},
    onReload: () => {},
    onError,
  });
  sync.destroy();
}

class CanvasEpochChanged extends Error {}
