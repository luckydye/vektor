import type {
  CanvasEditHandle,
  CanvasPoint,
  CanvasShape,
} from "#canvas/runtime/extensionApi.ts";

export interface CanvasEditHandleLimits {
  min: number;
  max: number;
  step: number;
  precision: number;
}

export function editHandleLimits(
  handle: CanvasEditHandle,
  shape: CanvasShape,
): CanvasEditHandleLimits {
  const max =
    typeof handle.max === "function"
      ? handle.max(shape)
      : (handle.max ?? Number.POSITIVE_INFINITY);
  return {
    min: handle.min ?? Number.NEGATIVE_INFINITY,
    max: Number.isFinite(max) ? max : Number.POSITIVE_INFINITY,
    step: handle.step ?? 0,
    precision: handle.precision ?? 0,
  };
}

function round(value: number, precision: number): number {
  const factor = 10 ** precision;
  return Math.round(value * factor) / factor;
}

export function normalizeEditValue(
  value: number,
  limits: CanvasEditHandleLimits,
): number {
  const clamped = Math.max(limits.min, Math.min(limits.max, value));
  if (limits.step > 0) {
    const base = Number.isFinite(limits.min) ? limits.min : 0;
    const steps = Math.round((clamped - base) / limits.step);
    const snapped = base + steps * limits.step;
    return round(Math.max(limits.min, Math.min(limits.max, snapped)), limits.precision);
  }
  return round(clamped, limits.precision);
}

export function editHandleDragVector(
  start: number,
  delta: CanvasPoint,
  scale: number,
  direction: CanvasPoint,
): number {
  const length = direction.x ** 2 + direction.y ** 2;
  if (length === 0) throw new Error("Edit handle drag direction must not be zero");
  const pixels = delta.x * direction.x + delta.y * direction.y;
  return start + pixels / (scale > 0 ? scale : 1) / length;
}

export function editHandleDragValue(
  start: number,
  delta: CanvasPoint,
  scale: number,
  axis: "x" | "y" = "x",
): number {
  return editHandleDragVector(start, delta, scale, {
    x: axis === "x" ? 1 : 0,
    y: axis === "y" ? 1 : 0,
  });
}

export function formatEditHandleValue(
  value: number,
  precision: number,
  unit?: string,
): string {
  const rounded = round(value, precision);
  const text = precision > 0 ? rounded.toFixed(precision) : String(Math.round(rounded));
  return unit ? `${text} ${unit}` : text;
}
