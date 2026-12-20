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
export * as model3d from "./model/index.ts";
export type { Mesh } from "./model/mesh.ts";
export {
  type CanvasHostPlatform,
  type CanvasPlatformOptions,
  configureCanvasPlatform,
} from "./platform.ts";
export { localCanvasTransport } from "./runtime/canvasDocument.ts";
export type {
  CanvasCommentDraft,
  CanvasEditChipView,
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
