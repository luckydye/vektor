import { iconMarkup } from "#canvas-lib/icons.ts";
import {
  createFreehandRecorder,
  FREEHAND_STYLE,
  type FreehandSample,
} from "#canvas-lib/render/freehand.ts";
import type {
  CanvasPointerGestureSample,
  CanvasToolProperty,
} from "#canvas-lib/runtime/extensionApi.ts";
import { CanvasTool } from "#canvas-lib/runtime/extensionApi.ts";

export const PEN_COLORS = [
  "#111827",
  "#ef4444",
  "#f97316",
  "#22c55e",
  "#3b82f6",
  "#8b5cf6",
] as const;

const PEN_SIZES = [2, 6, 10, 18, 32] as const;

const DRAW_TOOL_PROPERTIES = [
  {
    kind: "size",
    id: "size",
    label: "Size",
    options: PEN_SIZES,
    default: FREEHAND_STYLE.width,
  },
] as const satisfies readonly CanvasToolProperty[];

function freehandSample({
  event,
  world,
}: Pick<CanvasPointerGestureSample, "event" | "world">): FreehandSample {
  return {
    x: world.x,
    y: world.y,
    pressure: event.pointerType === "pen" ? event.pressure : undefined,
    time: event.timeStamp,
  };
}

export const DrawTool = CanvasTool.create({
  name: "draw",
  toolbar: { label: "Draw", icon: iconMarkup("pen-tool") },
  shortcut: "W",

  addProperties() {
    return DRAW_TOOL_PROPERTIES;
  },

  onPointerDown(at, event, ctx) {
    if (event.button !== 0 || (event.pointerType === "touch" && !event.isPrimary)) return;
    const recorder = createFreehandRecorder(
      {
        ...FREEHAND_STYLE,
        color: ctx.penColor(),
        width: ctx.property<number>("size"),
      },
      1 / ctx.viewportScale(),
    );
    const pointerId = event.pointerId;
    recorder.add([freehandSample({ event, world: at })]);

    let pendingSamples: CanvasPointerGestureSample[] = [];
    let frameId: number | null = null;
    const flushPendingSamples = (render: boolean) => {
      frameId = null;
      if (pendingSamples.length === 0) return;
      const samples = pendingSamples;
      pendingSamples = [];
      recorder.add(
        samples
          .filter((sample) => sample.event.pointerId === pointerId)
          .map(freehandSample),
      );
      if (render) ctx.setActiveStroke(recorder.stroke());
    };
    const cancelPendingFrame = () => {
      if (frameId === null) return;
      cancelAnimationFrame(frameId);
      frameId = null;
    };

    ctx.beginPointerGesture(event, {
      onMove: ({ samples }) => {
        pendingSamples.push(...samples);
        if (frameId === null) {
          frameId = requestAnimationFrame(() => flushPendingSamples(true));
        }
      },
      onEnd: () => {
        cancelPendingFrame();
        flushPendingSamples(false);
        const stroke = recorder.finish();
        ctx.setActiveStroke(null);
        if (stroke) {
          ctx.insertStroke({
            id: `stroke-${crypto.randomUUID()}`,
            ...stroke,
            updatedAt: Date.now(),
          });
        }
      },
      onCancel: () => {
        cancelPendingFrame();
        pendingSamples = [];
        ctx.setActiveStroke(null);
      },
    });
    ctx.clearSelection();
    ctx.setActiveStroke(recorder.stroke());
  },
});
