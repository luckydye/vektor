import { canvasPlatform } from "#canvas-lib/platform.ts";
import type {
  CanvasInputHandler,
  CanvasShape,
} from "#canvas-lib/runtime/extensionApi.ts";
import { createMediaShape } from "./media.ts";

type PasteFigmaClipboardOptions = {
  uploadMediaFile: (file: File) => Promise<string>;
  insertShape: (shape: CanvasShape) => void;
};

type PasteFigmaClipboardResult = {
  pasted: boolean;
  createdIds: string[];
  error?: unknown;
};

function isFigmaClipboardHtml(html: string): boolean {
  return html.includes("(figmeta)") && html.includes("(figma)");
}

export const figmaPasteInput: CanvasInputHandler = {
  priority: 80,
  handle: (event, context) => {
    const html = context.data?.getData("text/html") ?? "";
    if (!isFigmaClipboardHtml(html)) return false;
    event.preventDefault();
    context.command("paste-figma", { html, at: context.at() });
    return true;
  },
};

async function pasteFigmaClipboard(
  html: string,
  at: { x: number; y: number },
  options: PasteFigmaClipboardOptions,
): Promise<PasteFigmaClipboardResult> {
  const frames = await canvasPlatform().figma.clipboardToFrames(html);
  if (!frames || frames.length === 0) {
    return { pasted: false, createdIds: [] };
  }

  const maxW = Math.max(...frames.map((f) => f.width));
  const maxH = Math.max(...frames.map((f) => f.height));
  const scale = Math.min(1, 480 / Math.max(1, maxW), 360 / Math.max(1, maxH));

  const minX = Math.min(...frames.map((f) => f.x));
  const minY = Math.min(...frames.map((f) => f.y));
  const maxX = Math.max(...frames.map((f) => f.x + f.width));
  const maxY = Math.max(...frames.map((f) => f.y + f.height));
  const groupLeft = at.x - ((maxX - minX) * scale) / 2;
  const groupTop = at.y - ((maxY - minY) * scale) / 2;

  const createdIds: string[] = [];
  try {
    for (const frame of frames) {
      const file = new File([frame.svg], `${frame.name || "figma"}.svg`, {
        type: "image/svg+xml",
      });
      const src = await options.uploadMediaFile(file);
      const shape = createMediaShape({
        type: "image",
        at: {
          x: groupLeft + (frame.x - minX) * scale,
          y: groupTop + (frame.y - minY) * scale,
        },
        size: {
          width: Math.max(1, Math.round(frame.width * scale)),
          height: Math.max(1, Math.round(frame.height * scale)),
        },
        src,
        alt: frame.name,
        origin: "top-left",
      });
      options.insertShape(shape);
      createdIds.push(shape.id);
    }
    return { pasted: true, createdIds };
  } catch (error) {
    return { pasted: createdIds.length > 0, createdIds, error };
  }
}

export function pasteFigmaIntoCanvas(
  html: string,
  at: { x: number; y: number },
  options: PasteFigmaClipboardOptions & {
    setBusy: (busy: boolean) => void;
    select: (ids: string[]) => void;
    reportError: (error: unknown) => void;
  },
) {
  options.setBusy(true);
  void pasteFigmaClipboard(html, at, options).then((result) => {
    if (result.createdIds.length > 0) options.select(result.createdIds);
    if (result.error) options.reportError(result.error);
    options.setBusy(false);
  });
}
