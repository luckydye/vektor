export {
  CanvasCatchUpRefused,
  type CanvasJoined,
  type CanvasOutbox,
  type CanvasTransport,
  drainCanvasTransport,
} from "./document/canvasSync.ts";
export type {
  CanvasCollaborationFactory,
  CanvasDocumentCollaboration,
} from "./document/collaboration.ts";
export {
  type CanvasHostPlatform,
  type CanvasPlatformOptions,
  configureCanvasPlatform,
} from "./platform.ts";
export type { ShapeGradient } from "./render/gradient.ts";
export type { ShapeShadow } from "./render/shapeGeometry.ts";
export { localCanvasTransport } from "./runtime/canvasDocument.ts";
export type {
  CanvasCommentDraft,
  CanvasEditChipView,
  CanvasLayer,
  CanvasView,
} from "./runtime/controller.ts";
export type {
  CanvasSerializedShape,
  CanvasShape,
  CanvasStrokeSnapshot,
  CanvasToolId,
  CanvasToolProperty,
} from "./runtime/extensionApi.ts";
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
export { CanvasHostElement, canvasHostTag } from "./ui/CanvasHostElement.ts";
