import type {
  CanvasElementExtension,
  CanvasInputHandler,
  CanvasInputKind,
  CanvasToolExtension,
} from "#canvas-lib/runtime/extensionApi.ts";
import { CanvasDocumentLink } from "./documentLink.ts";
import { DrawTool } from "./drawTool.ts";
import { figmaPasteInput } from "./figma.ts";
import { CanvasFile } from "./files.ts";
import { CanvasGeo } from "./geo.ts";
import { canvasClipboardInput } from "./inputs.ts";
import { CanvasLine, LineTool } from "./line.ts";
import { CanvasLink } from "./link.ts";
import { CanvasAudio, CanvasImage, CanvasVideo } from "./media.ts";
import { CanvasModel } from "./model.ts";
import { CanvasPage } from "./page.ts";
import { CanvasSection } from "./section.ts";
import { CanvasText } from "./text.ts";

export const builtInElements = [
  CanvasText,
  CanvasImage,
  CanvasVideo,
  CanvasAudio,
  CanvasFile,
  CanvasPage,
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
