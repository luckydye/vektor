export {
  bboxIntersects,
  objectBounds,
  unionBBox,
} from "#canvas-lib/agent/objectBounds.ts";
export {
  type CanvasDocument,
  createCanvasDocument,
  localCanvasTransport,
} from "#canvas-lib/runtime/canvasDocument.ts";
export { bodyMarkdown, writeBodyMarkdown } from "./bodyText.ts";
export {
  CanvasCatchUpRefused,
  type CanvasJoined,
  type CanvasOutbox,
  type CanvasSync,
  type CanvasTransport,
  createCanvasSync,
} from "./canvasSync.ts";
export type {
  CanvasCollaborationFactory,
  CanvasDocumentCollaboration,
} from "./collaboration.ts";
export { compareHilbert, hilbertKey } from "./format/hilbert.ts";
export {
  buildLookup,
  decodeLookup,
  encodeLookup,
  idHash,
  type LookupTable,
  lookupOffsets,
} from "./format/lookup.ts";
export {
  applyRecord,
  BODY_FIELD,
  bodyDoc,
  type CanvasObject,
  compactBody,
  createObject,
  EXTENSION_STATE_TYPE,
  type FlattenedItem,
  flattenShape,
  flattenStroke,
  objectDeleted,
  objectRefs,
  objectToItem,
  objectType,
} from "./format/object.ts";
export {
  createClock,
  readProperty,
  sameValue,
  stateToGroups,
} from "./format/properties.ts";
export {
  assertBBox,
  assertPreamble,
  type BaseHeader,
  type BBox,
  ByteWriter,
  decodeHeaderPayload,
  decodeObjectPayload,
  decodeObjectSummary,
  encodeCursorRecord,
  encodeHeaderPayload,
  encodeObjectRecord,
  encodeRecord,
  HEADER_RECORD_BYTES,
  type ObjectRecord,
  type ObjectSummary,
  PREAMBLE_BYTES,
  preamble,
  type PropertyGroup,
  type PropertyValue,
  RecordKind,
  recordPayload,
  withSeq,
} from "./format/records.ts";
export {
  buildRTree,
  decodeRTree,
  encodeRTree,
  type PackedRTree,
  queryRTree,
} from "./format/rtree.ts";
export { streamRecords } from "./format/stream.ts";
export {
  type CanvasObjectStore,
  createCanvasObjectStore,
} from "./objectStore.ts";
