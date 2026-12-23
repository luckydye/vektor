import { iconMarkup } from "#canvas-lib/icons.ts";
import type { LiveText, RichTextTheme } from "#canvas-lib/render/richText.ts";
import { drawTextLayout } from "#canvas-lib/render/text.ts";
import type { CanvasGpu } from "#canvas-lib/render/webgl.ts";
import { CanvasRichTextElement } from "#canvas-lib/runtime/elementBase.ts";
import type {
  CanvasClientPoint,
  CanvasEditSession,
  CanvasPaintHelpers,
  CanvasShape,
} from "#canvas-lib/runtime/extensionApi.ts";
import { CanvasElement } from "#canvas-lib/runtime/extensionApi.ts";
import { clampFontScale } from "#canvas-lib/geometry.ts";
import { editorTheme, shapePlacement, shapeTextLayout } from "./shapePaint.ts";

function textEditor(shape: CanvasShape, at: CanvasClientPoint | null): CanvasEditSession {
  return { shapeId: shape.id, tag: "canvas-text", props: { caret: at } };
}

function textLayout(
  shape: CanvasShape,
  fontSize: number,
  color: string,
  invalidate: () => void,
  live: LiveText | null = null,
) {
  const theme = textTheme(shape, fontSize, color);
  return shapeTextLayout(shape, theme, Number.POSITIVE_INFINITY, invalidate, live);
}

function textTheme(shape: CanvasShape, fontSize: number, color: string): RichTextTheme {
  const theme = editorTheme(fontSize * (Number(shape.data.fontScale) || 1), color);
  return { ...theme, preserveWhitespace: true };
}

export const CanvasText = CanvasElement.create({
  name: "text",

  addOptions() {
    return {
      size: { width: 220, height: 21 },
      minSize: { width: 16, height: 16 },
      fontSize: 15,
      placeholder: "",
    };
  },

  addDefaults() {
    return {
      size: this.options.size,
      minSize: this.options.minSize,
      style: { color: "#ffffff" },
      data: { text: this.options.placeholder, fontScale: 1 },
    };
  },

  addCreation() {
    return {
      tool: {
        id: this.name,
        label: "Text" as const,
        shortcut: "R",
        icon: iconMarkup("text-tool"),
      },
      editOnCreate: "element" as const,
      doubleClick: true,
      create: (at: { x: number; y: number }) => createTextShape(at),
    };
  },

  addRender() {
    const { fontSize, minSize } = this.options;
    return {
      paint: (gpu: CanvasGpu, shape: CanvasShape, helpers: CanvasPaintHelpers) => {
        if (helpers.editing(shape.id)) return;
        const layout = textLayout(
          shape,
          fontSize,
          helpers.color("--canvas-text"),
          helpers.invalidate,
          helpers.editedText(shape.id),
        );
        if (layout) {
          const measured = {
            ...shape,
            frame: {
              ...shape.frame,
              width: Math.max(minSize.width, Math.ceil(layout.width)),
              height: Math.max(minSize.height, Math.ceil(layout.height)),
            },
          };
          drawTextLayout(
            gpu,
            layout,
            shapePlacement(measured, helpers, { x: 0, y: 0 }),
          );
        }
      },
      editor: textEditor,
      editorOverlay: true,
      cursor: () => "move",
      article: {
        style: (shape: CanvasShape) => ({
          "--canvas-text-font-size": `${fontSize * (Number(shape.data.fontScale) || 1)}px`,
        }),
      },
    };
  },

  addEditing() {
    const { fontSize } = this.options;
    return {
      handles: () => [
        {
          id: "fontSize",
          label: "Font size",
          at: () => ({ x: 1, y: 0 }),
          offset: { x: 16, y: -16 },
          cursor: "ew-resize",
          value: (shape: CanvasShape) => fontSize * (Number(shape.data.fontScale) || 1),
          min: 4,
          max: 400,
          step: 1,
          precision: 0,
          unit: "px",
          apply: (shape: CanvasShape, value: number, host) =>
            host.updateData(shape.id, {
              fontScale: clampFontScale(value / fontSize),
            }),
        },
      ],
    };
  },

  addBehavior() {
    const { minSize, placeholder } = this.options;
    return {
      transform: { move: true, resize: "font" as const, rotate: true },
      measurement: {
        measure: (shape: CanvasShape) => {
          const layout = textLayout(shape, this.options.fontSize, "#000", () => {});
          if (!layout) return null;
          return {
            width: Math.max(minSize.width, Math.ceil(layout.width)),
            height: Math.max(minSize.height, Math.ceil(layout.height)),
          };
        },
        fallback: (shape: CanvasShape) => {
          const text = typeof shape.data.text === "string" ? shape.data.text : "";
          const lines = (text || placeholder).split(/\n/);
          const longest = Math.max(1, ...lines.map((line) => line.length));
          return {
            width: Math.max(minSize.width, Math.ceil(longest * 8.5)),
            height: Math.max(minSize.height, Math.ceil(lines.length * 20.25)),
          };
        },
      },
    };
  },

  addInput() {
    return {
      paste: [
        {
          priority: 20,
          handle: (event, context) => {
            const html = context.data?.getData("text/html") ?? "";
            if (!html.trim()) return false;
            const text = context.data?.getData("text/plain") ?? "";
            if (
              context.command("paste-rich", { html, text, at: context.at() }) !== true
            ) {
              return false;
            }
            event.preventDefault();
            return true;
          },
        },
        {
          priority: 10,
          handle: (event, context) => {
            const text = context.data?.getData("text/plain") ?? "";
            if (!text.trim()) return false;
            event.preventDefault();
            context.command("paste-rich", { html: "", text, at: context.at() });
            return true;
          },
        },
      ],
    };
  },
});

class CanvasTextElement extends CanvasRichTextElement {
  protected readonly showHandle = false;
  protected readonly removeWhenEmpty = true;
  protected readonly tracksSize = true;

  protected placeText(shape: CanvasShape, live: LiveText, invalidate: () => void) {
    const { fontSize } = CanvasText.options;
    const text = textLayout(shape, fontSize, "#000", invalidate, live);
    return text && { text, at: { x: 0, y: 0 }, width: Math.max(text.width, 16) };
  }
}

if (typeof customElements !== "undefined" && !customElements.get("canvas-text")) {
  customElements.define("canvas-text", CanvasTextElement);
}

function createTextShape(at: { x: number; y: number }): CanvasShape {
  return {
    id: `shape-${crypto.randomUUID()}`,
    type: "text",
    frame: {
      x: Math.round(at.x),
      y: Math.round(at.y),
      width: CanvasText.defaults.minSize.width,
      height: CanvasText.defaults.minSize.height,
      rotation: 0,
    },
    style: { ...CanvasText.defaults.style },
    data: { ...CanvasText.defaults.data },
    updatedAt: Date.now(),
  };
}
