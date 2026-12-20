export * from "./document/index.ts";
export { PEN_COLORS } from "./extensions/drawTool.ts";
export { SHAPE_LIBRARY } from "./extensions/geo.ts";
export {
  builtInElements,
  builtInInputs,
  builtInTools,
} from "./extensions/index.ts";
export { loadMesh } from "./model/load.ts";
export {
  lookAt,
  multiply,
  perspective,
  rotationX,
  rotationY,
  translation,
} from "./model/math.ts";
export type { Mesh } from "./model/mesh.ts";
export {
  type CanvasHostPlatform,
  configureCanvasPlatform,
} from "./platform.ts";
export { releaseTileSurface } from "./render/tiles.ts";
export {
  type CanvasCommentDraft,
  type CanvasController,
  type CanvasEditChipView,
  type CanvasView,
  createCanvasController,
} from "./runtime/controller.ts";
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
  CanvasToolProperty,
} from "./runtime/extensionApi.ts";
export { CanvasElement, CanvasTool } from "./runtime/extensionApi.ts";
export {
  type CanvasEditMode,
  type CanvasImageProcessor,
  type CanvasInspector,
  type CanvasInspectorHandle,
  type CanvasPlugins,
  createCanvasPlugins,
  createInspectorHandle,
  slotDisabled,
} from "./runtime/plugins.ts";
export {
  CanvasExtensionManager,
  createCanvasExtensionManager,
} from "./runtime/registry.ts";
export { CanvasHostElement, canvasHostTag } from "./ui/CanvasHostElement.ts";
