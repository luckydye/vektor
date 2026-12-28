import { iconMarkup } from "#canvas-lib/icons.ts";
import type { TranslationKey } from "#canvas-lib/lang.ts";
import type { LayoutContent } from "#canvas-lib/layout/element.ts";
import { averageFill, shapeFill } from "#canvas-lib/render/gradient.ts";
import { remembered } from "#canvas-lib/render/lru.ts";
import type { LiveText, RichTextTheme } from "#canvas-lib/render/richText.ts";
import {
  contrastText,
  GEO_PARAGRAPH_GAP,
  type GeoKind,
  type GeoStyle,
  geoLabelBox,
  geoSizeAround,
  geoStyle,
  shadowReach,
} from "#canvas-lib/render/shapeGeometry.ts";
import { drawTextLayout } from "#canvas-lib/render/text.ts";
import type { CanvasGpu } from "#canvas-lib/render/webgl.ts";
import { CanvasRichTextElement } from "#canvas-lib/runtime/elementBase.ts";
import type {
  CanvasClientPoint,
  CanvasCreationContext,
  CanvasEditSession,
  CanvasPaintHelpers,
  CanvasPoint,
  CanvasShape,
} from "#canvas-lib/runtime/extensionApi.ts";
import { CanvasElement } from "#canvas-lib/runtime/extensionApi.ts";
import {
  blurProperty,
  hitTestOutline,
  outlineHandles,
  outlineProperties,
  paintSurface,
  SHAPE_KINDS,
} from "./outline.ts";
import { beginPointEdit } from "./pointEdit.ts";
import {
  editorTheme,
  shapePlacement,
  shapeTextLayout,
  shapeTextWidths,
} from "./shapePaint.ts";

function paintGeo(gpu: CanvasGpu, shape: CanvasShape, helpers: CanvasPaintHelpers) {
  paintSurface(gpu, shape, shapeFill(shape), helpers.scale);
  if (helpers.editing(shape.id)) return;
  const layout = labelLayout(
    shape,
    helpers.color("--canvas-text"),
    helpers.invalidate,
    helpers.editedText(shape.id),
  );
  if (!layout) return;
  drawTextLayout(gpu, layout.text, shapePlacement(shape, helpers, layout.at));
}

function labelColor(shape: CanvasShape, themeText: string) {
  const { textColor } = geoStyle(shape.data);
  return textColor || contrastText(averageFill(shape), themeText);
}

const labelThemes = new Map<string, RichTextTheme>();

function labelTheme(size: number, color: string, align: GeoStyle["align"]) {
  return remembered(labelThemes, `${size}|${color}|${align}`, 256, () => ({
    ...editorTheme(size, color),
    align,
    paragraphGap: GEO_PARAGRAPH_GAP,
  }));
}

function labelLayout(
  shape: CanvasShape,
  themeText: string,
  invalidate: () => void,
  live: LiveText | null,
) {
  if (!live && (typeof shape.data.text !== "string" || !shape.data.text.trim()))
    return null;
  const style = geoStyle(shape.data);
  const box = geoLabelBox(style, shape.frame);
  const theme = labelTheme(style.fontSize, labelColor(shape, themeText), style.align);
  const text = shapeTextLayout(shape, theme, box.width, invalidate, live);
  if (!text) return null;
  const free = box.height - text.height;
  const y =
    style.valign === "top"
      ? box.y
      : style.valign === "bottom"
        ? box.y + free
        : box.y + free / 2;
  return { text, at: { x: box.x, y }, width: box.width };
}

const labelContents = new Map<string, LayoutContent>();

/** The size of a shape that fits its label, for the width it is given. */
function labelContent(shape: CanvasShape): LayoutContent | null {
  const style = geoStyle(shape.data);
  const key = `${style.kind}|${style.padding}|${style.fontSize}|${style.align}|${shape.data.text}`;
  const known = labelContents.get(key);
  if (known) return known;
  const theme = labelTheme(style.fontSize, "#000", style.align);
  const widths = shapeTextWidths(shape, theme);
  if (!widths) return null;
  const widthAround = (width: number) =>
    Math.ceil(geoSizeAround(style, { width, height: 0 }).width);
  return remembered(labelContents, key, 4096, () => ({
    width: widthAround(widths.width),
    minWidth: widthAround(widths.minWidth),
    heightAt: (width) => {
      const box = geoLabelBox(style, { ...shape.frame, width });
      const text = shapeTextLayout(shape, theme, box.width, () => {});
      if (!text) throw new Error("The fonts of a measured label are loaded");
      return Math.ceil(
        geoSizeAround(style, { width: box.width, height: text.height }).height,
      );
    },
  }));
}

function geoEditor(shape: CanvasShape, at: CanvasClientPoint | null): CanvasEditSession {
  return { shapeId: shape.id, tag: "canvas-geo", props: { caret: at } };
}

const GEO_COLORS = [
  "#ffffff",
  "#dbeafe",
  "#dcfce7",
  "#fef3c7",
  "#fee2e2",
  "#ede9fe",
  "transparent",
] as const;

export const CanvasGeo = CanvasElement.create({
  name: "geo",

  addOptions() {
    return {
      colors: GEO_COLORS as readonly string[],
      size: { width: 200, height: 120 },
      minSize: { width: 4, height: 4 },
    };
  },

  addDefaults() {
    return {
      size: this.options.size,
      minSize: this.options.minSize,
      style: { color: this.options.colors[0] },
      data: { kind: "rect", text: "" },
    };
  },

  addCreation() {
    const { colors, size } = this.options;
    return {
      palette: colors,
      gradient: true,
      tool: {
        id: "shape",
        label: "Shape" as const,
        shortcut: "S",
        icon: iconMarkup("shapes-tool"),
      },
      properties: [
        {
          kind: "choice" as const,
          id: "kind",
          label: "Shape" as const,
          options: SHAPE_KINDS.map(({ value, label, icon }) => ({
            id: value,
            label,
            icon,
          })),
          default: "rect",
        },
      ],
      dragToSize: true,
      create: (at: CanvasPoint, ctx: CanvasCreationContext): CanvasShape => {
        const kind = ctx.property<GeoKind>("kind");
        const square = ["ellipse", "diamond", "triangle", "star"].includes(kind);
        return {
          id: `shape-${crypto.randomUUID()}`,
          type: "geo",
          frame: {
            x: Math.round(at.x),
            y: Math.round(at.y),
            width: square ? size.height : size.width,
            height: size.height,
            rotation: 0,
          },
          style: { color: ctx.color ?? colors[0] },
          data: { kind, text: "" },
          updatedAt: Date.now(),
        };
      },
    };
  },

  addRender() {
    return {
      paint: paintGeo,
      overflow: shadowReach,
      hitTest: hitTestOutline,
      cursor: () => "move",
      editor: geoEditor,
      editorOverlay: true,
      article: {
        background: false,
        style: (shape: CanvasShape) => {
          const style = geoStyle(shape.data);
          const box = geoLabelBox(style, shape.frame);
          return {
            "--canvas-geo-font-size": `${style.fontSize}px`,
            "--canvas-geo-color": labelColor(shape, "var(--canvas-text)"),
            "--canvas-geo-align": style.align,
            "--canvas-geo-valign":
              style.valign === "top"
                ? "flex-start"
                : style.valign === "bottom"
                  ? "flex-end"
                  : "center",
            "--canvas-geo-inset": `${box.y}px ${shape.frame.width - box.x - box.width}px ${
              shape.frame.height - box.y - box.height
            }px ${box.x}px`,
          };
        },
      },
    };
  },

  addBehavior() {
    return {
      transform: { move: true, resize: "box" as const, rotate: true },
      content: labelContent,
    };
  },

  addEvents() {
    return {
      doubleClick: (shape, host) => host.beginEdit(geoEditor(shape, null)),
    };
  },

  addEditing() {
    return { handles: outlineHandles };
  },

  addProperties() {
    return [
      ...outlineProperties("#334155"),
      blurProperty(shapeFill),
      {
        kind: "number",
        id: "fontSize",
        label: "Text size",
        icon: iconMarkup("text-size"),
        min: 1,
        max: 400,
        unit: "px",
        default: 18,
        row: "Text",
      },
      {
        kind: "select",
        id: "align",
        label: "Text alignment",
        options: [
          { value: "start", label: "Left", icon: iconMarkup("text-start") },
          { value: "center", label: "Center", icon: iconMarkup("text-center") },
          { value: "end", label: "Right", icon: iconMarkup("text-end") },
        ],
        default: "center",
        panelOnly: true,
        row: "Text",
      },
      {
        kind: "number",
        id: "padding",
        label: "Text padding",
        icon: iconMarkup("padding-sides"),
        min: 0,
        max: 400,
        unit: "px",
        default: 12,
        panelOnly: true,
        row: "Text",
      },
      {
        kind: "select",
        id: "valign",
        label: "Vertical alignment",
        options: [
          { value: "top", label: "Top", icon: iconMarkup("text-top") },
          { value: "middle", label: "Center", icon: iconMarkup("text-middle") },
          { value: "bottom", label: "Bottom", icon: iconMarkup("text-bottom") },
        ],
        default: "middle",
        panelOnly: true,
        row: "Text",
      },
    ] as const;
  },

  contextMenu(shape, host) {
    return [
      {
        id: "edit-points",
        label: "Edit points",
        icon: iconMarkup("edit-points"),
        run: () => beginPointEdit(shape, host),
      },
    ];
  },
});

class CanvasGeoElement extends CanvasRichTextElement {
  protected readonly showHandle = false;
  protected readonly removeWhenEmpty = false;

  protected placeText(shape: CanvasShape, live: LiveText, invalidate: () => void) {
    return labelLayout(shape, "#000", invalidate, live);
  }
}

if (typeof customElements !== "undefined" && !customElements.get("canvas-geo")) {
  customElements.define("canvas-geo", CanvasGeoElement);
}
