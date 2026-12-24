import { canvasPlatform } from "#canvas-lib/platform.ts";
import { remembered } from "#canvas-lib/render/lru.ts";
import type { ScreenQuad } from "#canvas-lib/render/primitives.ts";
import type { LiveText, RichTextTheme } from "#canvas-lib/render/richText.ts";
import { richTextLayout, richTextWidths } from "#canvas-lib/render/richText.ts";
import type { TextPlacement } from "#canvas-lib/render/text.ts";
import type { TextLayout } from "#canvas-lib/render/textLayout.ts";
import type {
  CanvasPaintHelpers,
  CanvasShape,
} from "#canvas-lib/runtime/extensionApi.ts";
import { pointOnRotatedShape } from "#canvas-lib/geometry.ts";

export function editorTheme(size: number, color: string): RichTextTheme {
  return {
    size,
    lineHeight: 1.35,
    color,
    headings: [1.75, 1.4, 1.2, 1.05, 1, 1].map((em) => em * size),
    headingLineHeight: 1.2,
    headingColor: color,
    headingFace: "bold",
    blockMargin: 0,
    headingMargin: { top: 0, bottom: 0 },
    listIndent: 24,
    itemMargin: 2,
    link: "#2563eb",
    muted: color,
    codeBackground: "rgba(15, 23, 42, 0.08)",
    divider: "rgba(15, 23, 42, 0.16)",
    accent: "#2563eb",
  };
}

const markdownHtml = new Map<string, string>();

function shapeMarkdownHtml(shape: CanvasShape): string {
  const text = typeof shape.data.text === "string" ? shape.data.text : "";
  return remembered(markdownHtml, text, 4096, () =>
    canvasPlatform().markdown.renderMessageMarkdown(text),
  );
}

export function shapeTextLayout(
  shape: CanvasShape,
  theme: RichTextTheme,
  width: number,
  invalidate: () => void,
  /** The text as it is being edited, laid out just like the stored one. */
  live: LiveText | null = null,
): TextLayout | null {
  return richTextLayout(live ?? shapeMarkdownHtml(shape), theme, width, invalidate);
}

/** The widths between which the text can be laid out, or null until its fonts are loaded. */
export function shapeTextWidths(shape: CanvasShape, theme: RichTextTheme) {
  return richTextWidths(shapeMarkdownHtml(shape), theme, () => {});
}

export function shapePlacement(
  shape: CanvasShape,
  helpers: Pick<CanvasPaintHelpers, "scale" | "dx" | "dy">,
  local: { x: number; y: number },
  clip?: TextPlacement["clip"],
): TextPlacement {
  const world = pointOnRotatedShape(shape.frame, local);
  return {
    origin: {
      x: world.x * helpers.scale + helpers.dx,
      y: world.y * helpers.scale + helpers.dy,
    },
    scale: helpers.scale,
    rotation: (shape.frame.rotation * Math.PI) / 180,
    clip,
  };
}

export function shapeQuad(
  shape: CanvasShape,
  helpers: Pick<CanvasPaintHelpers, "scale" | "dx" | "dy">,
  x: number,
  y: number,
  width: number,
  height: number,
): ScreenQuad {
  const placement = shapePlacement(shape, helpers, { x, y });
  const cos = Math.cos(placement.rotation) * helpers.scale;
  const sin = Math.sin(placement.rotation) * helpers.scale;
  return {
    origin: placement.origin,
    axisX: { x: cos * width, y: sin * width },
    axisY: { x: -sin * height, y: cos * height },
  };
}
