export * from "#canvas/document/index.ts";
export {
  builtInElements,
  builtInInputs,
  builtInTools,
} from "#canvas/extensions/index.ts";
export { releaseTileSurface } from "#canvas/render/tiles.ts";
export {
  CANVAS_ELEMENT_EVENTS,
  CanvasElementBase,
  type CanvasElementContext,
  CanvasRichTextElement,
  dragOnPointerDown,
  HostElement,
} from "#canvas/runtime/elementBase.ts";
export type {
  CanvasEditHandle,
  CanvasElementExtension,
  CanvasSerializedShape,
  CanvasShape,
  CanvasStrokeSnapshot,
  CanvasToolExtension,
  CanvasToolId,
} from "#canvas/runtime/extensionApi.ts";
export { CanvasElement, CanvasTool } from "#canvas/runtime/extensionApi.ts";
export {
  CanvasExtensionManager,
  createCanvasExtensionManager,
} from "#canvas/runtime/registry.ts";
export { Canvas } from "#canvas/ui/Canvas.tsx";
export { CanvasHostElement, canvasHostTag } from "#canvas/ui/CanvasHostElement.ts";
