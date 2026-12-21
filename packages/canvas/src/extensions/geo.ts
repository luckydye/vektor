import { iconMarkup } from "#canvas-lib/icons.ts";
import type { TranslationKey } from "#canvas-lib/lang.ts";
import { fillPath } from "#canvas-lib/render/paths.ts";
import {
  contrastText,
  dashPattern,
  GEO_PARAGRAPH_GAP,
  type GeoKind,
  geoLabelBox,
  geoOutline,
  geoStyle,
  nodesToWorld,
} from "#canvas-lib/render/shapeGeometry.ts";
import { drawTextLayout } from "#canvas-lib/render/text.ts";
import {
  distanceToSegment,
  flattenPath,
  pointInPolygon,
  strokePath,
} from "#canvas-lib/render/vector.ts";
import { type CanvasGpu, parseColor } from "#canvas-lib/render/webgl.ts";
import { CanvasRichTextElement } from "#canvas-lib/runtime/elementBase.ts";
import type {
  CanvasClientPoint,
  CanvasCreationContext,
  CanvasEditHandle,
  CanvasEditSession,
  CanvasHitTestHelpers,
  CanvasPaintHelpers,
  CanvasPoint,
  CanvasShape,
} from "#canvas-lib/runtime/extensionApi.ts";
import { CanvasElement } from "#canvas-lib/runtime/extensionApi.ts";
import { beginPointEdit } from "./pointEdit.ts";
import { editorTheme, shapePlacement, shapeTextLayout } from "./shapePaint.ts";

const HIT_SLOP = 6;

/** Distance from the corner to the 45° point of the corner arc, per radius px. */
const RADIUS_HANDLE_INSET = 1 - Math.SQRT1_2;

function outlineWorld(shape: CanvasShape, tolerance: number) {
  const style = geoStyle(shape.data);
  const outline = geoOutline(style.kind, shape.frame, shape.data);
  const flat = (nodes: Parameters<typeof nodesToWorld>[1], closed: boolean) =>
    flattenPath(nodesToWorld(shape.frame, nodes), closed, tolerance);
  return {
    style,
    body: { points: flat(outline.nodes, outline.closed), closed: outline.closed },
    details: outline.details.map((detail) => ({
      points: flat(detail.nodes, detail.closed),
      closed: detail.closed,
    })),
  };
}

function paintGeo(gpu: CanvasGpu, shape: CanvasShape, helpers: CanvasPaintHelpers) {
  const tolerance = 0.25 / helpers.scale;
  const { style, body, details } = outlineWorld(shape, tolerance);
  const fill = shape.style.color;
  if (body.closed && fill !== "transparent") {
    fillPath(gpu, { rings: [body.points], rule: "nonzero" }, parseColor(fill));
  }
  if (style.strokeWidth > 0 && style.stroke !== "transparent") {
    fillPath(
      gpu,
      strokePath([body, ...details], {
        width: style.strokeWidth,
        join: style.kind === "ellipse" ? "round" : "miter",
        pattern: dashPattern(style.dash, style.strokeWidth),
        tolerance,
      }),
      parseColor(style.stroke),
    );
  }
  if (helpers.editing(shape.id)) return;
  const layout = labelLayout(shape, helpers.color("--canvas-text"), helpers.invalidate);
  if (!layout) return;
  drawTextLayout(gpu, layout.text, shapePlacement(shape, helpers, layout.at));
}

function labelColor(shape: CanvasShape, themeText: string) {
  const { textColor } = geoStyle(shape.data);
  return textColor || contrastText(shape.style.color, themeText);
}

function labelLayout(shape: CanvasShape, themeText: string, invalidate: () => void) {
  if (typeof shape.data.text !== "string" || !shape.data.text.trim()) return null;
  const style = geoStyle(shape.data);
  const box = geoLabelBox(style, shape.frame);
  const theme = {
    ...editorTheme(style.fontSize, labelColor(shape, themeText)),
    align: style.align,
    paragraphGap: GEO_PARAGRAPH_GAP,
  };
  const text = shapeTextLayout(shape, theme, box.width, invalidate);
  if (!text) return null;
  const free = box.height - text.height;
  const y =
    style.valign === "top"
      ? box.y
      : style.valign === "bottom"
        ? box.y + free
        : box.y + free / 2;
  return { text, at: { x: box.x, y } };
}

function hitTestGeo(
  shape: CanvasShape,
  world: CanvasPoint,
  helpers: CanvasHitTestHelpers,
) {
  const screenTolerance =
    helpers.worldToScreen({ x: 1, y: 0 }).x - helpers.worldToScreen({ x: 0, y: 0 }).x;
  const tolerance = 0.5 / Math.max(screenTolerance, 1e-6);
  const { style, body } = outlineWorld(shape, tolerance);
  if (body.closed && pointInPolygon(world, body.points)) return "body";
  const screen = helpers.worldToScreen(world);
  const slop = HIT_SLOP + (style.strokeWidth * screenTolerance) / 2;
  const points = body.points.map(helpers.worldToScreen);
  const count = body.closed ? points.length : points.length - 1;
  for (let i = 0; i < count; i++) {
    if (distanceToSegment(screen, points[i], points[(i + 1) % points.length]) <= slop) {
      return "body";
    }
  }
  return null;
}

function geoEditor(shape: CanvasShape, at: CanvasClientPoint | null): CanvasEditSession {
  return { shapeId: shape.id, tag: "canvas-geo", props: { caret: at } };
}

const SHAPE_KINDS = [
  { value: "rect", label: "Rectangle", icon: iconMarkup("geo-rect") },
  { value: "ellipse", label: "Ellipse", icon: iconMarkup("geo-ellipse") },
  { value: "diamond", label: "Diamond", icon: iconMarkup("geo-diamond") },
  { value: "triangle", label: "Triangle", icon: iconMarkup("geo-triangle") },
  { value: "hexagon", label: "Hexagon", icon: iconMarkup("geo-hexagon") },
  {
    value: "parallelogram",
    label: "Parallelogram",
    icon: iconMarkup("geo-parallelogram"),
  },
  { value: "star", label: "Star", icon: iconMarkup("geo-star") },
  { value: "cylinder", label: "Cylinder", icon: iconMarkup("geo-cylinder") },
] as const;

const GEO_COLORS = [
  "#ffffff",
  "#dbeafe",
  "#dcfce7",
  "#fef3c7",
  "#fee2e2",
  "#ede9fe",
  "transparent",
] as const;

export const STROKE_COLORS = [
  "#334155",
  "#111827",
  "#2563eb",
  "#16a34a",
  "#d97706",
  "#dc2626",
  "#7c3aed",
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
      hitTest: hitTestGeo,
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
    return {
      handles: (shape: CanvasShape) => {
        const handles: CanvasEditHandle[] = [];
        if (geoStyle(shape.data).kind === "rect") {
          handles.push({
            id: "radius",
            label: "Corner radius",
            at: (current) => {
              const inset =
                Math.min(
                  geoStyle(current.data).radius,
                  current.frame.width / 2,
                  current.frame.height / 2,
                ) * RADIUS_HANDLE_INSET;
              return {
                x: inset / current.frame.width,
                y: inset / current.frame.height,
              };
            },
            drag: () => ({ x: RADIUS_HANDLE_INSET, y: RADIUS_HANDLE_INSET }),
            offset: { x: 14, y: 14 },
            cursor: "ew-resize",
            value: (current) => geoStyle(current.data).radius,
            min: 0,
            max: (current) => Math.min(current.frame.width, current.frame.height) / 2,
            step: 1,
            precision: 0,
            unit: "px",
            apply: (current, value, host) =>
              host.updateData(current.id, { radius: Math.round(value) }),
          });
        }
        handles.push({
          id: "strokeWidth",
          label: "Outline width",
          at: () => ({ x: 1, y: 0.5 }),
          offset: { x: 16, y: 0 },
          cursor: "ew-resize",
          value: (current) => geoStyle(current.data).strokeWidth,
          min: 0,
          max: 48,
          step: 1,
          precision: 0,
          unit: "px",
          apply: (current, value, host) =>
            host.updateData(current.id, { strokeWidth: Math.round(value) }),
        });
        return handles;
      },
    };
  },

  addProperties() {
    return [
      {
        kind: "select",
        id: "kind",
        label: "Shape",
        options: SHAPE_KINDS,
        default: "rect",
      },
      {
        kind: "swatches",
        id: "stroke",
        label: "Outline",
        ring: true,
        options: STROKE_COLORS,
        default: "#334155",
      },
      {
        kind: "select",
        id: "dash",
        label: "Outline",
        showValue: true,
        options: [
          { value: "solid", label: "Solid", icon: iconMarkup("line-solid") },
          { value: "dashed", label: "Dashed", icon: iconMarkup("line-dashed") },
          { value: "dotted", label: "Dotted", icon: iconMarkup("line-dotted") },
        ],
        default: "solid",
      },
      {
        kind: "select",
        id: "fontSize",
        label: "Text size",
        icon: iconMarkup("text-size"),
        showValue: true,
        options: [
          { value: 14, label: "Small" },
          { value: 18, label: "Medium" },
          { value: 24, label: "Large" },
          { value: 36, label: "Extra large" },
        ],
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
}

if (typeof customElements !== "undefined" && !customElements.get("canvas-geo")) {
  customElements.define("canvas-geo", CanvasGeoElement);
}
