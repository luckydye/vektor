export {
  applyCanvasOperations,
  CanvasEditError,
  describeCanvas,
} from "./agent/format.ts";
export {
  sceneShapes,
  sceneStrokes,
  type StoredSnapshot,
} from "./agent/model.ts";
export { CANVAS_OPERATION_SCHEMA } from "./agent/schema.ts";
export * from "./document/index.ts";
export {
  type CanvasHostPlatform,
  configureCanvasPlatform,
} from "./platform.ts";
export { decodePng, encodePng, type Raster } from "./raster/rasterizer.ts";
export { renderScene, type SceneShape } from "./raster/scene.ts";
export { serverFonts } from "./raster/text.ts";
export type { CanvasExtensionManager } from "./runtime/registry.ts";
