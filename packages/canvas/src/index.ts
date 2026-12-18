export * from "./document/index.ts";
export {
  builtInElements,
  builtInInputs,
  builtInTools,
} from "./extensions/index.ts";
export { releaseTileSurface } from "./render/tiles.ts";
export {
  CANVAS_ELEMENT_EVENTS,
  CanvasElementBase,
  type CanvasElementContext,
  CanvasRichTextElement,
  dragOnPointerDown,
  HostElement,
} from "./runtime/elementBase.ts";
export type {
  CanvasEditHandle,
  CanvasElementExtension,
  CanvasSerializedShape,
  CanvasShape,
  CanvasStrokeSnapshot,
  CanvasToolExtension,
  CanvasToolId,
} from "./runtime/extensionApi.ts";
export { CanvasElement, CanvasTool } from "./runtime/extensionApi.ts";
export {
  CanvasExtensionManager,
  createCanvasExtensionManager,
} from "./runtime/registry.ts";
export { CanvasHostElement, canvasHostTag } from "./ui/CanvasHostElement.ts";
