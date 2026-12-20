import {
  buildLookup,
  decodeLookup,
  encodeLookup,
  type LookupTable,
} from "#canvas-lib/document/format/lookup.ts";
import {
  assertPreamble,
  type BaseHeader,
  type BBox,
  ByteWriter,
  decodeHeaderPayload,
  encodeHeaderPayload,
  encodeRecord,
  HEADER_RECORD_BYTES,
  PREAMBLE_BYTES,
  preamble,
  RecordKind,
  recordPayload,
} from "#canvas-lib/document/format/records.ts";
import {
  buildRTree,
  decodeRTree,
  encodeRTree,
  type PackedRTree,
} from "#canvas-lib/document/format/rtree.ts";

export interface CanvasStorage {
  stat(key: string): Promise<{ size: number } | null>;
  readStream(
    key: string,
    range?: { start: number; end: number },
  ): Promise<ReadableStream<Uint8Array> | null>;
  put(key: string, data: Uint8Array): Promise<unknown>;
  putStream(key: string, stream: ReadableStream<Uint8Array>): Promise<unknown>;
  list(options: {
    prefix: string;
    cursor?: string;
  }): Promise<{ files: { key: string; size: number }[]; cursor?: string }>;
  baseKey(documentId: string): Promise<string>;
  commitBaseKey(documentId: string, from: string, to: string): Promise<boolean>;
  warn?(message: string, details?: Record<string, unknown>): void;
}

const RANGE_GAP_BYTES = 16 * 1024;

export function canvasPrefix(documentId: string): string {
  return `documents/${documentId}/`;
}

export function newBaseKey(documentId: string): string {
  return `${canvasPrefix(documentId)}base-${crypto.randomUUID()}.vcanvas`;
}

export function segmentKey(
  documentId: string,
  firstSeq: number,
  lastSeq: number,
): string {
  return `${canvasPrefix(documentId)}seg-${firstSeq}-${lastSeq}.vcanvas`;
}

export function newFoldKey(documentId: string): string {
  return `${canvasPrefix(documentId)}fold-${crypto.randomUUID()}.vcanvas`;
}

type CanvasBlobName =
  | { kind: "base" }
  | { kind: "fold" }
  | { kind: "segment"; firstSeq: number; lastSeq: number };

export function parseCanvasBlobKey(key: string): CanvasBlobName | null {
  const name = key.slice(key.lastIndexOf("/") + 1);
  if (/^base-[0-9a-f-]+\.vcanvas$/.test(name)) return { kind: "base" };
  if (/^fold-[0-9a-f-]+\.vcanvas$/.test(name)) return { kind: "fold" };
  const segment = /^seg-(\d+)-(\d+)\.vcanvas$/.exec(name);
  if (segment) {
    return { kind: "segment", firstSeq: Number(segment[1]), lastSeq: Number(segment[2]) };
  }
  return null;
}

async function streamBytes(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let length = 0;
  for await (const chunk of stream) {
    chunks.push(chunk);
    length += chunk.length;
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}

async function readBlobRange(
  storage: CanvasStorage,
  key: string,
  start: number,
  end: number,
): Promise<Uint8Array> {
  if (end <= start) return new Uint8Array(0);
  const stream = await storage.readStream(key, {
    start,
    end: end - 1,
  });
  if (!stream) throw new Error(`Canvas blob ${key} is missing from storage`);
  const bytes = await streamBytes(stream);
  if (bytes.length !== end - start) throw new Error(`Short read of canvas blob ${key}`);
  return bytes;
}

interface Span {
  offset: number;
  length: number;
}

export async function readSpans(
  storage: CanvasStorage,
  key: string,
  spans: readonly Span[],
): Promise<Map<number, Uint8Array>> {
  const sorted = [...spans].sort((a, b) => a.offset - b.offset);
  const result = new Map<number, Uint8Array>();
  let i = 0;
  while (i < sorted.length) {
    const start = sorted[i].offset;
    let end = start + sorted[i].length;
    let j = i + 1;
    while (j < sorted.length && sorted[j].offset - end < RANGE_GAP_BYTES) {
      end = Math.max(end, sorted[j].offset + sorted[j].length);
      j++;
    }
    const bytes = await readBlobRange(storage, key, start, end);
    for (let k = i; k < j; k++) {
      const span = sorted[k];
      result.set(
        span.offset,
        bytes.subarray(span.offset - start, span.offset - start + span.length),
      );
    }
    i = j;
  }
  return result;
}

export interface CanvasBase {
  key: string;
  size: number;
  header: BaseHeader;
  tree: PackedRTree;
  ids: LookupTable;
  refs: LookupTable;
  hashByOffset: Map<number, bigint>;
}

function invertIds(ids: LookupTable): Map<number, bigint> {
  const byOffset = new Map<number, bigint>();
  for (let i = 0; i < ids.offsets.length; i++)
    byOffset.set(ids.offsets[i], ids.hashes[i]);
  return byOffset;
}

export async function readCanvasBase(
  storage: CanvasStorage,
  key: string,
): Promise<CanvasBase> {
  const info = await storage.stat(key);
  if (!info) throw new Error(`Canvas base ${key} is missing from storage`);
  const head = await readBlobRange(storage, key, 0, PREAMBLE_BYTES + HEADER_RECORD_BYTES);
  assertPreamble(head);
  const headerRecord = head.subarray(PREAMBLE_BYTES);
  if (headerRecord[0] !== RecordKind.header)
    throw new Error(`Canvas base ${key} has no header`);
  const header = decodeHeaderPayload(recordPayload(headerRecord));
  const start = header.index.offset;
  const tables = await readBlobRange(
    storage,
    key,
    start,
    header.refs.offset + header.refs.length,
  );
  const payloadAt = (span: { offset: number; length: number }) =>
    recordPayload(
      tables.subarray(span.offset - start, span.offset - start + span.length),
    );
  const ids = decodeLookup(payloadAt(header.ids));
  return {
    key,
    size: info.size,
    header,
    tree: decodeRTree(payloadAt(header.index)),
    ids,
    refs: decodeLookup(payloadAt(header.refs)),
    hashByOffset: invertIds(ids),
  };
}

export function baseRecordLength(base: CanvasBase, offset: number): number {
  const offsets = base.tree.offsets;
  let low = 0;
  let high = offsets.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (offsets[mid] <= offset) low = mid + 1;
    else high = mid;
  }
  if (offsets[low - 1] !== offset) throw new Error(`No base record at ${offset}`);
  return (low < offsets.length ? offsets[low] : base.size) - offset;
}

export interface BaseEntry {
  hash: bigint;
  refHashes: bigint[];
  bbox: BBox;
  key: bigint;
  length: number;
}

async function* withPrefix(
  head: Uint8Array,
  rest: AsyncIterable<Uint8Array>,
): AsyncGenerator<Uint8Array> {
  yield head;
  yield* rest;
}

function toStream(chunks: AsyncIterable<Uint8Array>): ReadableStream<Uint8Array> {
  const iterator = chunks[Symbol.asyncIterator]();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await iterator.next();
      if (done) controller.close();
      else controller.enqueue(value);
    },
    async cancel() {
      await iterator.return?.();
    },
  });
}

export async function putBlobStream(
  storage: CanvasStorage,
  key: string,
  chunks: AsyncIterable<Uint8Array>,
): Promise<void> {
  await storage.putStream(key, toStream(chunks));
}

export async function writeCanvasBase(
  storage: CanvasStorage,
  key: string,
  plan: { coveredSeq: number; bounds: BBox; entries: readonly BaseEntry[] },
  records: AsyncIterable<Uint8Array>,
): Promise<CanvasBase> {
  const encodedLength = (payloadLength: number) => {
    const writer = new ByteWriter();
    writer.varint(payloadLength);
    return 1 + writer.length + payloadLength;
  };
  const placeholder = buildRTree(
    plan.entries.map((entry) => ({ bbox: entry.bbox, offset: 0, key: entry.key })),
  );
  const indexLength = encodedLength(encodeRTree(placeholder).length);
  const idsLength = encodedLength(4 + 16 * plan.entries.length);
  const refCount = plan.entries.reduce((sum, entry) => sum + entry.refHashes.length, 0);
  const refsLength = encodedLength(4 + 16 * refCount);
  const indexOffset = PREAMBLE_BYTES + HEADER_RECORD_BYTES;
  const idsOffset = indexOffset + indexLength;
  const refsOffset = idsOffset + idsLength;
  let offset = refsOffset + refsLength;
  const offsets = plan.entries.map((entry) => {
    const at = offset;
    offset += entry.length;
    return at;
  });
  const size = offset;

  const tree = buildRTree(
    plan.entries.map((entry, i) => ({
      bbox: entry.bbox,
      offset: offsets[i],
      key: entry.key,
    })),
  );
  const ids = buildLookup(
    plan.entries.map((entry, i) => ({ hash: entry.hash, offset: offsets[i] })),
  );
  const refs = buildLookup(
    plan.entries.flatMap((entry, i) =>
      entry.refHashes.map((hash) => ({ hash, offset: offsets[i] })),
    ),
  );
  const header: BaseHeader = {
    count: plan.entries.length,
    coveredSeq: plan.coveredSeq,
    bounds: plan.bounds,
    index: { offset: indexOffset, length: indexLength },
    ids: { offset: idsOffset, length: idsLength },
    refs: { offset: refsOffset, length: refsLength },
  };
  const head = new ByteWriter();
  head.raw(preamble());
  head.raw(encodeRecord(RecordKind.header, encodeHeaderPayload(header)));
  head.raw(encodeRecord(RecordKind.index, encodeRTree(tree)));
  head.raw(encodeRecord(RecordKind.ids, encodeLookup(ids)));
  head.raw(encodeRecord(RecordKind.refs, encodeLookup(refs)));
  if (head.length !== offsets[0] && plan.entries.length > 0) {
    throw new Error("Canvas base tables do not match their planned size");
  }

  async function* checked(): AsyncGenerator<Uint8Array> {
    let index = 0;
    for await (const record of records) {
      const entry = plan.entries[index];
      if (!entry || record.length !== entry.length) {
        throw new Error("Canvas base record does not match its plan");
      }
      index++;
      yield record;
    }
    if (index !== plan.entries.length) throw new Error("Canvas base is missing records");
  }

  await putBlobStream(storage, key, withPrefix(head.finish(), checked()));
  return { key, size, header, tree, ids, refs, hashByOffset: invertIds(ids) };
}
