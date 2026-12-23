import { iconMarkup } from "#canvas-lib/icons.ts";
import type { TranslationKey } from "#canvas-lib/lang.ts";
import { blurBackdrop } from "#canvas-lib/render/backdrop.ts";
import { averageFill, fillOpacity, shapeFill } from "#canvas-lib/render/gradient.ts";
import { remembered } from "#canvas-lib/render/lru.ts";
import { fillPath } from "#canvas-lib/render/paths.ts";
import type { LiveText, RichTextTheme } from "#canvas-lib/render/richText.ts";
import {
  contrastText,
  GEO_PARAGRAPH_GAP,
  type GeoKind,
  type GeoStyle,
  geoLabelBox,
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
  hitTestOutline,
  outlineHandles,
  outlineProperties,
  SHAPE_KINDS,
  shadowOutline,
  shapeOutline,
  strokeOutline,
} from "./outline.ts";
import { beginPointEdit } from "./pointEdit.ts";
import { editorTheme, shapePlacement, shapeTextLayout } from "./shapePaint.ts";

function paintGeo(gpu: CanvasGpu, shape: CanvasShape, helpers: CanvasPaintHelpers) {
  const outline = shapeOutline(shape, helpers.scale);
  const fill = shapeFill(shape);
  const opacity = fillOpacity(fill);
  shadowOutline(gpu, shape, outline, opacity.max > 0);
  if (outline.closed) {
    const { blur } = outline.style;
    if (blur > 0 && opacity.min < 1) blurBackdrop(gpu, outline.fill, shape.frame, blur);
    fillPath(gpu, outline.fill, shape.frame, fill);
  }
  strokeOutline(gpu, shape, outline);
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
      {
        kind: "number",
        id: "blur",
        label: "Background blur",
        icon: iconMarkup("blur"),
        min: 0,
        max: 200,
        unit: "px",
        default: 0,
        when: (shape: CanvasShape) => fillOpacity(shapeFill(shape)).min < 1,
      },
      {
        kind: "number",
        id: "fontSize",
        label: "Text size",
        icon: iconMarkup("text-size"),
        min: 1,
        max: 400,
        unit: "px",
        default: 18,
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
