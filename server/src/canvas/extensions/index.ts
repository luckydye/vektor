import { CanvasDocumentLink } from "#canvas/extensions/documentLink.ts";
import { DrawTool } from "#canvas/extensions/drawTool.ts";
import { figmaPasteInput } from "#canvas/extensions/figma.ts";
import { CanvasFile } from "#canvas/extensions/files.ts";
import { CanvasGeo } from "#canvas/extensions/geo.ts";
import { canvasClipboardInput } from "#canvas/extensions/inputs.ts";
import { CanvasLine, LineTool } from "#canvas/extensions/line.ts";
import { CanvasLink } from "#canvas/extensions/link.ts";
import { CanvasAudio, CanvasImage, CanvasVideo } from "#canvas/extensions/media.ts";
import { CanvasModel } from "#canvas/extensions/model.ts";
import { CanvasSection } from "#canvas/extensions/section.ts";
import { CanvasText } from "#canvas/extensions/text.ts";
import type {
  CanvasElementExtension,
  CanvasInputHandler,
  CanvasInputKind,
  CanvasToolExtension,
} from "#canvas/runtime/extensionApi.ts";

export const builtInElements = [
  CanvasText,
  CanvasImage,
  CanvasVideo,
  CanvasAudio,
  CanvasFile,
  CanvasModel,
  CanvasDocumentLink,
  CanvasLink,
  CanvasSection,
  CanvasGeo,
  CanvasLine,
] satisfies readonly CanvasElementExtension[];

export const builtInTools = [DrawTool, LineTool] satisfies readonly CanvasToolExtension[];

export const builtInInputs = {
  paste: [canvasClipboardInput, figmaPasteInput],
} satisfies Partial<Record<CanvasInputKind, readonly CanvasInputHandler[]>>;
