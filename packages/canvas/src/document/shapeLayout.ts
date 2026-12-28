import {
  constrainedIds,
  type LayoutAnchor,
  type LayoutRule,
  type LayoutSide,
} from "#canvas-lib/layout/constraint.ts";
import { type LayoutHold, type LayoutMaterial, RIGID } from "#canvas-lib/layout/element.ts";

export const LAYOUT_KINDS = ["free", "row", "column", "wrap", "grid"] as const;
export type ShapeLayoutKind = (typeof LAYOUT_KINDS)[number];

/** How a container arranges its children. Every kind keeps the settings of the others. */
export interface ShapeLayout {
  kind: ShapeLayoutKind;
  gap: number;
  justify: "start" | "center" | "end" | "space-between";
  align: "start" | "center" | "end";
  columns: number;
}

/** `fixed` is the size in the frame, `fit` that of the content, and numbers share free space. */
export type ShapeSizing = "fixed" | "fit" | number;

export type ShapeLimits = readonly [min: number, max: number | null];
export type Sides = readonly [left: number, top: number, right: number, bottom: number];

type Data = Record<string, unknown>;
type Pair<T> = readonly [horizontal: T, vertical: T];

export const DEFAULT_LAYOUT: ShapeLayout = {
  kind: "free",
  gap: 12,
  justify: "start",
  align: "start",
  columns: 2,
};
export const DEFAULT_PADDING: Sides = [16, 16, 16, 16];

const isAmount = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;

function oneOf<T>(options: readonly T[], value: unknown, other: T): T {
  return options.includes(value as T) ? (value as T) : other;
}

function pairOf<T>(value: unknown, read: (item: unknown) => T): Pair<T> {
  const items = Array.isArray(value) ? value : [];
  return [read(items[0]), read(items[1])];
}

/** Null for elements that leave their content where it is. */
export function layoutOf(data: Data): ShapeLayout | null {
  const stored = data.layout as Partial<ShapeLayout> | null | undefined;
  if (!stored || !LAYOUT_KINDS.includes(stored.kind as ShapeLayoutKind)) return null;
  const { gap, justify, align, columns } = stored;
  return {
    kind: stored.kind as ShapeLayoutKind,
    gap: isAmount(gap) ? gap : DEFAULT_LAYOUT.gap,
    justify: oneOf(["start", "center", "end", "space-between"], justify, "start"),
    align: oneOf(["start", "center", "end"], align, "start"),
    columns: isAmount(columns) ? Math.min(24, Math.max(1, Math.round(columns))) : 2,
  };
}

export function paddingOf(data: Data): Sides {
  const sides = Array.isArray(data.layoutPadding) ? data.layoutPadding : [];
  return DEFAULT_PADDING.map((side, i) => (isAmount(sides[i]) ? sides[i] : side)) as never;
}

export function layoutParentOf(data: Data): string | null {
  return typeof data.layoutParent === "string" ? data.layoutParent : null;
}

export function layoutOrderOf(data: Data): number {
  return typeof data.layoutOrder === "number" ? data.layoutOrder : 0;
}

/**
 * Shapes from bottom to top. A layout is one layer with all that is in it, and only `z` decides
 * between its children.
 */
export function stackShapes<
  T extends { id: string; type: string; z?: number; data: Data },
>(shapes: Iterable<T>, layerOf: (type: T["type"]) => number): T[] {
  const all = new Map<string, T>();
  for (const shape of shapes) all.set(shape.id, shape);
  const roots: T[] = [];
  const children = new Map<string, T[]>();
  for (const shape of all.values()) {
    const id = layoutParentOf(shape.data);
    const parent = id === null ? undefined : all.get(id);
    const siblings = parent && children.get(parent.id);
    if (siblings) siblings.push(shape);
    else if (parent && layoutOf(parent.data)) children.set(parent.id, [shape]);
    else roots.push(shape);
  }
  const byZ = (a: T, b: T) => (a.z ?? 0) - (b.z ?? 0) || a.id.localeCompare(b.id);
  const stack = new Set<T>();
  const add = (shape: T) => {
    if (stack.has(shape)) return;
    stack.add(shape);
    children.get(shape.id)?.sort(byZ).forEach(add);
  };
  roots.sort((a, b) => layerOf(a.type) - layerOf(b.type) || byZ(a, b)).forEach(add);
  // Those that contain each other in a circle have no root.
  if (stack.size < all.size) for (const shape of all.values()) add(shape);
  return [...stack];
}

export function sizingOf(data: Data): Pair<ShapeSizing> {
  return pairOf(data.layoutSize, (value) =>
    value === "fit" || (isAmount(value) && value > 0) ? value : "fixed",
  );
}

export function limitsOf(data: Data): Pair<ShapeLimits> {
  return pairOf(data.layoutLimits, (value) => {
    const [low, high] = Array.isArray(value) ? value : [];
    const min = isAmount(low) ? low : 0;
    return [min, isAmount(high) ? Math.max(min, high) : null];
  });
}

export function holdOf(data: Data): Pair<LayoutHold> {
  return pairOf(data.layoutHold, (value) => {
    const hold = value as LayoutHold | null | undefined;
    switch (hold?.to) {
      case "start":
      case "center":
      case "end":
        if (Number.isFinite(hold.distance)) return hold;
        break;
      case "stretch":
        if (Number.isFinite(hold.start) && Number.isFinite(hold.end)) return hold;
    }
    return { to: "position" };
  });
}

export function isPinned(data: Data): boolean {
  return data.layoutPinned === true;
}

export function motionOf(data: Data): Pick<LayoutMaterial, "mass" | "damping"> {
  const { mass, damping } = (data.layoutMotion ?? {}) as Partial<LayoutMaterial>;
  return {
    mass: isAmount(mass) && mass > 0 ? mass : RIGID.mass,
    damping: isAmount(damping) ? damping : RIGID.damping,
  };
}

const isAnchor = (value: unknown): value is LayoutAnchor => {
  const { id, axis, at } = (value ?? {}) as Partial<LayoutAnchor>;
  return typeof id === "string" && (axis === 0 || axis === 1) && Number.isFinite(at);
};
const isSide = (value: unknown): value is LayoutSide =>
  isAnchor({ at: 0, ...(value as LayoutSide) });

function isRule(value: unknown): value is LayoutRule {
  const rule = (value ?? {}) as LayoutRule;
  switch (rule.kind) {
    case "place":
      return isAnchor(rule.a) && isAnchor(rule.b) && Number.isFinite(rule.offset);
    case "proportion":
      return (
        isSide(rule.a) &&
        isSide(rule.b) &&
        Number.isFinite(rule.ratio) &&
        Number.isFinite(rule.offset)
      );
    case "separate":
      return (
        Array.isArray(rule.ids) &&
        rule.ids.length === 2 &&
        rule.ids.every((id) => typeof id === "string") &&
        isAmount(rule.gap)
      );
    default:
      return false;
  }
}

/**
 * How an element depends on others, or its height on its width. It is the first in all of its
 * rules, and the one that gives way.
 */
export function layoutRules(data: Data): readonly LayoutRule[] {
  return Array.isArray(data.layoutRules) ? data.layoutRules.filter(isRule) : [];
}

/** Binds a copy to the copies of what the original was bound to, and to nothing else. */
export function rebindLayout(data: Data, copies: ReadonlyMap<string, string>): Data {
  const parent = layoutParentOf(data);
  const rename = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(rename);
    if (value && typeof value === "object") {
      return Object.fromEntries(
        Object.entries(value).map(([key, item]) => [key, rename(item)]),
      );
    }
    return typeof value === "string" ? (copies.get(value) ?? value) : value;
  };
  return {
    ...(parent !== null && { layoutParent: copies.get(parent) ?? null }),
    ...(data.layoutRules !== undefined && {
      layoutRules: layoutRules(data)
        .filter((rule) => constrainedIds(rule).every((id) => copies.has(id)))
        .map(rename),
    }),
  };
}
