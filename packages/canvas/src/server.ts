export type { BBox } from "./document/format/records.ts";
export {
  type ModelFormat,
  type ModelRenderOptions,
  renderModelPng,
} from "./model/render.ts";
export {
  type CanvasHostPlatform,
  type CanvasPlatformOptions,
  configureCanvasPlatform,
} from "./platform.ts";
export {
  applyCanvasOperations,
  CANVAS_OPERATION_SCHEMA,
  CanvasEditError,
  CanvasRenderError,
  type CanvasRenderOptions,
  type CanvasRenderResult,
  describeCanvas,
  renderCanvasPng,
} from "./server/agent.ts";
export {
  CanvasCatchUpError,
  type CanvasDocumentHandle,
  type CanvasLoadQuery,
  type CanvasSnapshot,
  type CanvasStorage,
  type OpenCanvasOptions,
  openCanvas,
} from "./server/canvas.ts";
