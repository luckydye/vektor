import {
  holdOf,
  isPinned,
  layoutOf,
  layoutOrderOf,
  layoutParentOf,
  layoutRules,
  limitsOf,
  motionOf,
  paddingOf,
  type ShapeLayout,
  type ShapeSizing,
  sizingOf,
} from "#canvas-lib/document/shapeLayout.ts";
import type { CanvasPoint, CanvasRect } from "#canvas-lib/geometry.ts";
import {
  constrainedIds,
  type LayoutConstraint,
  type LayoutRule,
} from "#canvas-lib/layout/constraint.ts";
import {
  AXES,
  type Axis,
  extent,
  type LayoutContent,
  type LayoutElement,
  type LayoutExtent,
  type LayoutHold,
  type LayoutMode,
  layoutElement,
  RIGID,
} from "#canvas-lib/layout/element.ts";
import { CanvasLayout, type LayoutRect } from "#canvas-lib/layout/layout.ts";
import { REQUIRED } from "#canvas-lib/layout/problem.ts";
import { remembered } from "#canvas-lib/render/lru.ts";
import type { CanvasElementExtension, CanvasShape } from "./extensionApi.ts";
import { sameItems } from "./state.ts";

/** Resistance of what the user moves, so that others give way to it but pinned ones do not. */
const LEADING = 1e4;
/** Rounds stored frames, which keeps repeated edits from drifting. */
const PRECISION = 100;
/** Differences below this come from rounding. */
const NOTICEABLE = 0.02;

export interface AutoLayoutOptions {
  extension: (shape: CanvasShape) => CanvasElementExtension;
  /** The frame of an element, with the size of its text if that decides it. */
  bounds: (shape: CanvasShape) => CanvasRect;
  /** Whether an element or what is in it still has to be loaded. */
  isPartial: (id: string) => boolean;
}

export interface AutoLayoutEdit {
  shapes: ReadonlyMap<string, CanvasShape>;
  /** Elements the user has just moved or resized. */
  leaders: ReadonlySet<string>;
  isWarm: boolean;
  /** What an element looks like on the screen right now. */
  shown: (id: string) => CanvasRect;
}

/** Where a dragged element goes when it is let go. `parent` is null outside of containers. */
export interface Landing {
  parent: string | null;
  /** The sibling it goes in front of, or null for the end. */
  before: string | null;
  /** Marks the place between siblings. */
  line: readonly [CanvasPoint, CanvasPoint] | null;
}

export interface SpacingZone {
  id: string;
  /** The gap, or a side of the padding: left, top, right or bottom. */
  kind: "gap" | 0 | 1 | 2 | 3;
  rect: CanvasRect;
  axis: Axis;
  /** Which direction along the axis makes it larger. */
  sign: 1 | -1;
}

interface Entry {
  shape: CanvasShape;
  frame: CanvasRect;
  parent: CanvasShape | null;
  children: readonly LayoutElement[];
  isLeading: boolean;
  isDependent: readonly [boolean, boolean];
  element: LayoutElement;
}

export type AutoLayout = ReturnType<typeof createAutoLayout>;

const toRect = ({ x, y, width, height }: CanvasRect): LayoutRect => [
  x,
  y,
  x + width,
  y + height,
];
const toFrame = ([left, top, right, bottom]: LayoutRect): CanvasRect => ({
  x: left,
  y: top,
  width: right - left,
  height: bottom - top,
});
const round = (value: number) => Math.round(value * PRECISION) / PRECISION;
const contains = ([left, top, right, bottom]: LayoutRect, { x, y }: CanvasPoint) =>
  x >= left && x <= right && y >= top && y <= bottom;

/** Compares plain values, since stored ones are read anew after every change. */
function isEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  const [keys, others] = [Object.keys(a), Object.keys(b)];
  return (
    keys.length === others.length &&
    keys.every((key) => isEqual(a[key as keyof typeof a], b[key as keyof typeof b]))
  );
}

/** Whether both ask for the same. Children and content count by identity. */
function isSameElement(a: LayoutElement, b: LayoutElement): boolean {
  return (
    a.content === b.content &&
    sameItems(a.children, b.children) &&
    isEqual(
      { ...a, children: null, content: null },
      { ...b, children: null, content: null },
    )
  );
}

function modeOf(layout: ShapeLayout, isFitting: boolean): LayoutMode {
  const { kind, gap, justify, align, columns } = layout;
  if (kind === "free") return { kind };
  if (kind === "wrap") return { kind, gap };
  if (kind === "grid") {
    // Fractions need a width to share out.
    const track = isFitting ? "content" : { fr: 1 };
    return { kind, gap, rows: [], columns: Array.from({ length: columns }, () => track) };
  }
  return { kind, gap, justify, align };
}

function mainAxisOf(layout: ShapeLayout): Axis | null {
  if (layout.kind === "row") return 0;
  return layout.kind === "column" ? 1 : null;
}

const ratioContents = new Map<number, LayoutContent>();

/** Gives an element the height that keeps its proportions. */
function ratioContent(ratio: number): LayoutContent {
  return remembered(ratioContents, ratio, 1024, () => ({
    width: 0,
    minWidth: 0,
    heightAt: (width) => width * ratio,
  }));
}

/** Keeps the shapes of containers, and those that rules connect, arranged. */
export function createAutoLayout(options: AutoLayoutOptions) {
  const engine = new CanvasLayout();
  let entries = new Map<string, Entry>();
  let childIds = new Map<string, string[]>();
  let rules: { owner: string; index: number; rule: LayoutRule }[] = [];
  const constraints = new WeakMap<LayoutRule, LayoutConstraint>();

  const isContainer = (shape: CanvasShape) =>
    options.extension(shape).behavior.container !== undefined;
  const layouts = new WeakMap<CanvasShape, ShapeLayout | null>();
  const layoutIn = (shape: CanvasShape) => {
    let layout = layouts.get(shape);
    if (layout === undefined) {
      layout = isContainer(shape) ? layoutOf(shape.data) : null;
      layouts.set(shape, layout);
    }
    return layout;
  };
  const isArranging = (shape: CanvasShape) =>
    layoutIn(shape) !== null && !options.isPartial(shape.id);
  /** Lines follow other elements, so they cannot be arranged themselves. */
  const isArrangeable = (shape: CanvasShape) => {
    const { transform, reshape } = options.extension(shape).behavior;
    return transform.move && !reshape;
  };
  const hasOwnSize = (shape: CanvasShape) =>
    options.extension(shape).behavior.transform.resize !== "box";
  const keepsRatio = (shape: CanvasShape) =>
    options.extension(shape).behavior.transform.aspectLocked === true;

  function parentIn(all: ReadonlyMap<string, CanvasShape>, shape: CanvasShape) {
    const id = layoutParentOf(shape.data);
    const parent = id === null ? undefined : all.get(id);
    return parent && isArrangeable(shape) && isArranging(parent) ? parent : null;
  }

  function findRules(all: ReadonlyMap<string, CanvasShape>) {
    return [...all.values()].flatMap((shape) =>
      shape.data.layoutRules === undefined
        ? []
        : layoutRules(shape.data)
            .map((rule, index) => ({ owner: shape.id, index, rule }))
            .filter(({ rule }) =>
              constrainedIds(rule).every((id) => {
                const other = all.get(id);
                return other && isArrangeable(other) && !options.isPartial(id);
              }),
            ),
    );
  }

  function constraintOf(rule: LayoutRule): LayoutConstraint {
    let constraint = constraints.get(rule);
    if (!constraint) {
      constraint = { rule, strength: REQUIRED };
      constraints.set(rule, constraint);
    }
    return constraint;
  }

  function contentOf(shape: CanvasShape, sizing: readonly ShapeSizing[]) {
    const frame = options.bounds(shape);
    if (keepsRatio(shape)) return ratioContent(frame.height / frame.width);
    if (!sizing.includes("fit")) return null;
    return options.extension(shape).behavior.content?.(shape) ?? null;
  }

  function compose(
    shape: CanvasShape,
    parent: CanvasShape | null,
    children: readonly LayoutElement[],
    isLeading: boolean,
    isDependent: readonly [boolean, boolean],
    override: readonly [ShapeSizing, ShapeSizing] | null = null,
  ): LayoutElement {
    const { data } = shape;
    const frame = options.bounds(shape);
    const outer = parent && layoutIn(parent);
    const isPlaced = outer !== null && outer.kind !== "free";
    const main = outer && mainAxisOf(outer);
    const layout = isArranging(shape) ? layoutIn(shape) : null;
    const sizing = override ?? sizingOf(data);
    const content = layout || hasOwnSize(shape) ? null : contentOf(shape, sizing);
    const limits = limitsOf(data);
    const { minSize } = options.extension(shape).defaults;
    const hold = holdOf(data).map(
      (own, axis): LayoutHold =>
        own.to === "stretch" && typeof sizing[axis] !== "number"
          ? { to: "start", distance: own.start }
          : own,
    ) as unknown as LayoutElement["hold"];

    const fits = (axis: Axis) =>
      sizing[axis] === "fit" &&
      (content !== null || (layout !== null && !(layout.kind === "wrap" && axis === 0)));
    const fills = (axis: Axis) =>
      typeof sizing[axis] === "number" &&
      outer !== null &&
      outer.kind !== "wrap" &&
      (isPlaced || hold[axis].to === "stretch");
    const size = AXES.map((axis): LayoutExtent => {
      const [low, max] = limits[axis];
      const min = Math.max(low, axis === 0 ? minSize.width : minSize.height);
      const preferred = (): LayoutExtent["preferred"] => {
        if (isDependent[axis]) return "any";
        if (!hasOwnSize(shape)) {
          if (keepsRatio(shape) && axis === 1) return "hug";
          if (fills(axis)) return "content";
          if (fits(axis)) return "hug";
        }
        return axis === 0 ? frame.width : frame.height;
      };
      return extent(preferred(), min, Math.max(min, max ?? Number.POSITIVE_INFINITY));
    }) as unknown as LayoutElement["size"];

    const along = main ?? 0;
    const share = sizing[along];
    const isFilling = main !== null && typeof share === "number" && fills(main);
    const origin = parent ? options.bounds(parent) : { x: 0, y: 0 };
    return layoutElement(shape.id, {
      children,
      position: isPlaced ? [0, 0] : [frame.x - origin.x, frame.y - origin.y],
      hold,
      size,
      padding: layout ? paddingOf(data) : [0, 0, 0, 0],
      material: {
        ...motionOf(data),
        stiffness: isPinned(data)
          ? Number.POSITIVE_INFINITY
          : isLeading
            ? LEADING
            : RIGID.stiffness,
        compliance: isFilling || fits(along) ? 1 : 0,
        expansion: isFilling ? share : 0,
      },
      layout: layout ? modeOf(layout, fits(0)) : { kind: "free" },
      content,
    });
  }

  /** Which sizes only follow from others. The first of a rule gives way unless it leads. */
  function findDependent(leaders: ReadonlySet<string>) {
    const dependent = new Map<string, [boolean, boolean]>();
    for (const { rule } of rules) {
      if (rule.kind !== "proportion") continue;
      const isLed = leaders.has(rule.a.id) && !leaders.has(rule.b.id);
      const { id, axis } = isLed ? rule.b : rule.a;
      const sides = dependent.get(id) ?? [false, false];
      sides[axis] = true;
      dependent.set(id, sides);
    }
    return dependent;
  }

  /** Arranges everything again that an edit has an influence on. */
  function update({ shapes: all, leaders, isWarm, shown }: AutoLayoutEdit) {
    const needed = (shape: CanvasShape) =>
      shape.data.layout !== undefined || shape.data.layoutSize !== undefined;
    rules = findRules(all);
    const bound = new Set(rules.flatMap(({ rule }) => constrainedIds(rule)));
    const members = new Map<string, CanvasShape[]>();
    const roots: CanvasShape[] = [];
    for (const shape of all.values()) {
      const parent =
        shape.data.layoutParent === undefined ? null : parentIn(all, shape);
      if (parent) {
        const siblings = members.get(parent.id);
        if (siblings) siblings.push(shape);
        else members.set(parent.id, [shape]);
        continue;
      }
      const isSizedByContent = () =>
        sizingOf(shape.data).includes("fit") &&
        options.extension(shape).behavior.content !== undefined;
      if (
        bound.has(shape.id) ||
        (needed(shape) &&
          !options.isPartial(shape.id) &&
          (isArranging(shape) || isSizedByContent()))
      ) {
        roots.push(shape);
      }
    }

    const dependent = findDependent(leaders);
    const before = entries;
    entries = new Map();
    childIds = new Map();
    // Starts at the roots, so elements that contain each other in a circle are left out.
    const visit = (shape: CanvasShape, parent: CanvasShape | null): LayoutElement => {
      const inside = (members.get(shape.id) ?? []).sort(
        (a, b) =>
          layoutOrderOf(a.data) - layoutOrderOf(b.data) || (a.id < b.id ? -1 : 1),
      );
      childIds.set(
        shape.id,
        inside.map((child) => child.id),
      );
      const own = inside.map((child) => visit(child, shape));
      const old = before.get(shape.id);
      const children = old && sameItems(old.children, own) ? old.children : own;
      const isLeading = leaders.has(shape.id);
      const isDependent = dependent.get(shape.id) ?? ([false, false] as const);
      const frame = options.bounds(shape);
      const isCurrent =
        old?.shape === shape &&
        old.frame.width === frame.width &&
        old.frame.height === frame.height &&
        old.parent === parent &&
        old.children === children &&
        old.isLeading === isLeading &&
        sameItems(old.isDependent, isDependent) &&
        (old.element.content !== null || !sizingOf(shape.data).includes("fit"));
      let element = isCurrent
        ? old.element
        : compose(shape, parent, children, isLeading, isDependent);
      // One that has only moved keeps everything else, which is all a tree needs to move along.
      const { position } = element;
      if (old && isSameElement(old.element, { ...element, position: old.element.position })) {
        element = sameItems(old.element.position, position)
          ? old.element
          : { ...old.element, position };
      }
      entries.set(shape.id, {
        shape,
        frame,
        parent,
        children,
        isLeading,
        isDependent,
        element,
      });
      return element;
    };
    const trees = roots.map((root) => visit(root, null));
    const active = rules.filter(({ rule }) =>
      constrainedIds(rule).every((id) => entries.has(id)),
    );
    rules = active;
    engine.update({
      roots: trees,
      constraints: active.map(({ rule }) => constraintOf(rule)),
      isWarm,
      placeOf: (id) => toRect(shown(id)),
    });
  }

  function has(id: string): boolean {
    return entries.has(id);
  }

  function entryOf(id: string): Entry {
    const entry = entries.get(id);
    if (!entry) throw new Error(`Canvas element ${id} is not arranged`);
    return entry;
  }

  /** The container that arranges an element, or null if none does. */
  function parentOf(id: string): string | null {
    return entries.get(id)?.parent?.id ?? null;
  }

  function kindOf(id: string) {
    const entry = entries.get(id);
    return entry && isArranging(entry.shape) ? layoutIn(entry.shape) : null;
  }

  /** Whether the container decides where an element is. */
  function isPlaced(id: string): boolean {
    const parent = parentOf(id);
    return parent !== null && kindOf(parent)?.kind !== "free";
  }

  /** The outermost container around an element, or itself. */
  function rootOf(id: string): string {
    const parent = parentOf(id);
    return parent === null ? id : rootOf(parent);
  }

  function isInside(id: string, container: string): boolean {
    let at: string | null = parentOf(id);
    while (at !== null && at !== container) at = parentOf(at);
    return at !== null;
  }

  function descendants(id: string): string[] {
    return (childIds.get(id) ?? []).flatMap((child) => [child, ...descendants(child)]);
  }

  /** What has to be written so that stored frames match what was arranged since the last call. */
  function takeCorrections(): { shape: CanvasShape; frame: Partial<CanvasRect> }[] {
    const result: { shape: CanvasShape; frame: Partial<CanvasRect> }[] = [];
    for (const id of engine.takeArranged()) {
      const { shape } = entryOf(id);
      const solved = toFrame(engine.rectOf(id));
      const stored = options.bounds(shape);
      const keys = hasOwnSize(shape)
        ? (["x", "y"] as const)
        : (["x", "y", "width", "height"] as const);
      const changed = keys.filter((key) => Math.abs(solved[key] - stored[key]) > NOTICEABLE);
      if (changed.length === 0) continue;
      result.push({
        shape,
        frame: Object.fromEntries(changed.map((key) => [key, round(solved[key])])),
      });
    }
    return result;
  }

  /** Whether an element is no longer where the layout has put it. */
  function hasStrayed(shape: CanvasShape): boolean {
    if (!has(shape.id)) return true;
    const solved = toFrame(engine.rectOf(shape.id));
    const stored = options.bounds(shape);
    return (["x", "y", "width", "height"] as const).some(
      (key) => Math.abs(solved[key] - stored[key]) > NOTICEABLE,
    );
  }

  /** The distances an element keeps in a free container once the user has put it elsewhere. */
  function movedHold(shape: CanvasShape): LayoutHold[] | null {
    const parent = parentOf(shape.id);
    const hold = holdOf(shape.data);
    if (parent === null || isPlaced(shape.id)) return null;
    if (hold.every(({ to }) => to === "position")) return null;
    const moved = holdAt(options.bounds(shape), parent, [hold[0].to, hold[1].to]);
    return isEqual(moved, hold) ? null : moved;
  }

  function holdAt(
    frame: CanvasRect,
    parent: string,
    to: readonly [LayoutHold["to"], LayoutHold["to"]],
  ): LayoutHold[] {
    const own = toRect(frame);
    const outer = engine.rectOf(parent);
    const padding = paddingOf(entryOf(parent).shape.data);
    return AXES.map((axis): LayoutHold => {
      const start = round(own[axis] - outer[axis] - padding[axis]);
      const end = round(outer[axis + 2] - padding[axis + 2] - own[axis + 2]);
      switch (to[axis]) {
        case "position":
          return { to: "position" };
        case "stretch":
          return { to: "stretch", start, end };
        case "start":
          return { to: "start", distance: start };
        case "end":
          return { to: "end", distance: end };
        case "center":
          return { to: "center", distance: round((start - end) / 2) };
      }
    });
  }

  /** What an element can choose from on an axis, given its container and content. */
  function sizingOptions(shape: CanvasShape, axis: Axis): ("fixed" | "fit" | "fill")[] {
    if (hasOwnSize(shape)) return [];
    if (keepsRatio(shape) && axis === 1) return [];
    const layout = kindOf(shape.id);
    const canFit = layout
      ? !(layout.kind === "wrap" && axis === 0)
      : options.extension(shape).behavior.content !== undefined;
    const parent = parentOf(shape.id);
    const outer = parent === null ? null : kindOf(parent);
    return [
      "fixed",
      ...(canFit ? (["fit"] as const) : []),
      ...(outer && outer.kind !== "wrap" ? (["fill"] as const) : []),
    ];
  }

  /** The size in effect on an axis: what is stored, unless that is not possible here. */
  function sizingIn(shape: CanvasShape, axis: Axis): ShapeSizing {
    const sizing = sizingOf(shape.data)[axis];
    const name = typeof sizing === "number" ? "fill" : sizing;
    const isStretched = isPlaced(shape.id) || holdOf(shape.data)[axis].to === "stretch";
    if (name === "fill" && !isStretched) return "fixed";
    return sizingOptions(shape, axis).includes(name) ? sizing : "fixed";
  }

  /** The sizes an element would have if it fitted its content or filled its container. */
  function snaps(id: string): { axis: Axis; size: number; sizing: ShapeSizing }[] {
    const isFree = !isPlaced(id);
    return (["fit", "fill"] as const).flatMap((name) => {
      const { shape, parent, children, isDependent } = entryOf(id);
      const sizing = AXES.map((axis) => {
        const isPossible = sizingOptions(shape, axis).includes(name);
        // Filling a free container also moves the element, so a resize cannot end there.
        if (!isPossible || (name === "fill" && isFree)) return sizingIn(shape, axis);
        return name === "fit" ? "fit" : 1;
      }) as unknown as [ShapeSizing, ShapeSizing];
      const element = compose(shape, parent, children, false, isDependent, sizing);
      const replace = (at: LayoutElement): LayoutElement => {
        if (at.id === id) return element;
        if (!isInside(id, at.id)) return at;
        return { ...at, children: at.children.map(replace) };
      };
      const rect = engine.preview(id, replace);
      if (!rect) return [];
      return AXES.flatMap((axis) => {
        const size = rect[axis + 2] - rect[axis];
        const isOffered = name === "fit" ? sizing[axis] === "fit" : sizing[axis] === 1;
        return isOffered && size >= 1 ? [{ axis, size, sizing: sizing[axis] }] : [];
      });
    });
  }

  /**
   * Where `dragged` goes when let go at `pointer`. Within its own container it is only put in
   * another order, unless `goesInside` asks for the innermost container.
   */
  function landing(
    dragged: ReadonlySet<string>,
    first: CanvasShape,
    pointer: CanvasPoint,
    goesInside: boolean,
  ): Landing {
    const home = parentOf(first.id);
    const isHome =
      home !== null &&
      isPlaced(first.id) &&
      !goesInside &&
      contains(engine.shownRectOf(home), pointer);
    const parent = isHome ? home : containerAt(null, dragged, options.bounds(first), pointer, goesInside);
    if (parent === null) return { parent, before: null, line: null };
    const layout = kindOf(parent);
    if (!layout || layout.kind === "free") return { parent, before: null, line: null };
    return slotAt(parent, layout, dragged, pointer);
  }

  function containerAt(
    parent: string | null,
    dragged: ReadonlySet<string>,
    size: CanvasRect,
    pointer: CanvasPoint,
    goesInside: boolean,
  ): string | null {
    const isAmongPlaced = parent !== null && kindOf(parent)?.kind !== "free";
    const takes = (id: string) => {
      if (dragged.has(id) || kindOf(id) === null || entryOf(id).shape.locked) return false;
      const rect = engine.shownRectOf(id);
      if (!contains(rect, pointer)) return false;
      // Next to elements of its own size it becomes a sibling, not a child.
      const isRoomy =
        rect[2] - rect[0] > size.width + 1 &&
        rect[3] - rect[1] > size.height + 1;
      return goesInside || isRoomy || !isAmongPlaced;
    };
    const candidates =
      parent === null
        ? [...entries].flatMap(([id, entry]) => (entry.parent ? [] : [id]))
        : (childIds.get(parent) ?? []);
    const z = (id: string) => entryOf(id).shape.z ?? 0;
    const top = candidates.filter(takes).sort((a, b) => z(b) - z(a))[0];
    if (top === undefined) return null;
    return containerAt(top, dragged, size, pointer, goesInside) ?? top;
  }

  function slotAt(
    parent: string,
    layout: ShapeLayout,
    dragged: ReadonlySet<string>,
    { x, y }: CanvasPoint,
  ): Landing {
    const siblings = (childIds.get(parent) ?? []).filter((id) => !dragged.has(id));
    const before = siblings.find((id) => {
      const [left, top, right, bottom] = engine.shownRectOf(id);
      const isLeft = x < (left + right) / 2;
      if (layout.kind === "row") return isLeft;
      if (layout.kind === "column") return y < (top + bottom) / 2;
      return y < top || (y < bottom && isLeft);
    });
    const marked = before ?? siblings.at(-1);
    if (marked === undefined) return { parent, before: null, line: null };
    const [left, top, right, bottom] = engine.shownRectOf(marked);
    const offset = Math.max(layout.gap / 2, 1);
    const line = (): Landing["line"] => {
      if (layout.kind === "column") {
        const at = before === undefined ? bottom + offset : top - offset;
        return [
          { x: left, y: at },
          { x: right, y: at },
        ];
      }
      const at = before === undefined ? right + offset : left - offset;
      return [
        { x: at, y: top },
        { x: at, y: bottom },
      ];
    };
    return { parent, before: before ?? null, line: line() };
  }

  /** Orders that put `count` elements in front of `before`, and new ones for others if needed. */
  function orders(
    parent: string,
    before: string | null,
    moved: readonly string[],
  ): Map<string, number> {
    const siblings = (childIds.get(parent) ?? []).filter((id) => !moved.includes(id));
    const index = before === null ? siblings.length : siblings.indexOf(before);
    if (index < 0) throw new Error(`${before} is not in ${parent}`);
    const orderOf = (id: string | undefined) =>
      id === undefined ? null : layoutOrderOf(entryOf(id).shape.data);
    const low = orderOf(siblings[index - 1]) ?? (orderOf(siblings[index]) ?? 0) - 1;
    const high = orderOf(siblings[index]) ?? low + moved.length + 1;
    const step = (high - low) / (moved.length + 1);
    if (step > 1e-6) {
      return new Map(moved.map((id, i) => [id, low + step * (i + 1)]));
    }
    // Without room between two neighbours, all of them are numbered anew.
    const all = [...siblings.slice(0, index), ...moved, ...siblings.slice(index)];
    return new Map(all.map((id, i) => [id, i]));
  }

  /** Empty space of a container that can be dragged to change it, gaps first. */
  function spacingZones(id: string): SpacingZone[] {
    const layout = kindOf(id);
    if (!layout) return [];
    const zones: SpacingZone[] = [];
    const children = childIds.get(id) ?? [];
    const zone = (
      kind: SpacingZone["kind"],
      rect: LayoutRect,
      axis: Axis,
      sign: 1 | -1,
    ) => zones.push({ id, kind, rect: toFrame(rect), axis, sign });
    for (let i = 1; i < children.length && layout.kind !== "free"; i++) {
      const a = engine.shownRectOf(children[i - 1]);
      const b = engine.shownRectOf(children[i]);
      // In wraps and grids the next child can start a new line.
      const axis = mainAxisOf(layout) ?? (b[1] >= a[3] ? 1 : 0);
      if (axis === 0) {
        if (b[0] < a[2]) continue;
        zone("gap", [a[2], Math.min(a[1], b[1]), b[0], Math.max(a[3], b[3])], 0, 1);
      } else {
        zone("gap", [Math.min(a[0], b[0]), a[3], Math.max(a[2], b[2]), b[1]], 1, 1);
      }
    }
    const [left, top, right, bottom] = engine.shownRectOf(id);
    const padding = paddingOf(entryOf(id).shape.data);
    const inner = [
      left + padding[0],
      top + padding[1],
      right - padding[2],
      bottom - padding[3],
    ];
    zone(0, [left, top, inner[0], bottom], 0, 1);
    zone(1, [inner[0], top, inner[2], inner[1]], 1, 1);
    zone(2, [inner[2], top, right, bottom], 0, -1);
    zone(3, [inner[0], inner[3], inner[2], bottom], 1, -1);
    return zones;
  }

  /** Lines from the sides that hold an element to the edges of its container. */
  function holdLines(id: string): [CanvasPoint, CanvasPoint][] {
    const parent = parentOf(id);
    if (parent === null || isPlaced(id)) return [];
    const own = engine.shownRectOf(id);
    const outer = engine.shownRectOf(parent);
    const middle = (rect: LayoutRect, axis: Axis) => (rect[axis] + rect[axis + 2]) / 2;
    const hold = holdOf(entryOf(id).shape.data);
    return AXES.flatMap((axis) => {
      const start = [own[axis], outer[axis]];
      const end = [own[axis + 2], outer[axis + 2]];
      const spans = {
        position: [],
        start: [start],
        center: [[middle(own, axis), middle(outer, axis)]],
        end: [end],
        stretch: [start, end],
      }[hold[axis].to];
      const across = middle(own, axis === 0 ? 1 : 0);
      return spans.map(
        (span) =>
          span.map((along) =>
            axis === 0 ? { x: along, y: across } : { x: across, y: along },
          ) as [CanvasPoint, CanvasPoint],
      );
    });
  }

  /** How far a rule is from being met, in pixels. */
  function violation(rule: LayoutRule): number {
    const at = ({ id, axis, at }: { id: string; axis: Axis; at: number }) => {
      const rect = engine.rectOf(id);
      return rect[axis] * (1 - at) + rect[axis + 2] * at;
    };
    const length = ({ id, axis }: { id: string; axis: Axis }) =>
      at({ id, axis, at: 1 }) - at({ id, axis, at: 0 });
    switch (rule.kind) {
      case "place":
        return Math.abs(at(rule.a) - at(rule.b) - rule.offset);
      case "proportion":
        return Math.abs(length(rule.a) - rule.ratio * length(rule.b) - rule.offset);
      case "separate": {
        const [a, b] = rule.ids.map((id) => engine.rectOf(id));
        const gaps = AXES.flatMap((axis) => [b[axis] - a[axis + 2], a[axis] - b[axis + 2]]);
        return Math.max(0, rule.gap - Math.max(...gaps));
      }
      default:
        throw new Error(`Rules of kind ${rule.kind} are not stored`);
    }
  }

  return {
    engine,
    update,
    has,
    isArrangeable,
    isPlaced,
    isInside,
    rootOf,
    parentOf,
    kindOf,
    childrenOf: (id: string): readonly string[] => childIds.get(id) ?? [],
    descendants,
    takeCorrections,
    hasStrayed,
    movedHold,
    holdAt,
    sizingOptions,
    sizingIn,
    snaps,
    landing,
    orders,
    spacingZones,
    holdLines,
    violation,
    ids: () => entries.keys(),
    /** Rules that have an influence on any of the given elements. */
    rulesOf: (ids: ReadonlySet<string>) =>
      rules.filter(({ rule }) => constrainedIds(rule).some((id) => ids.has(id))),
    shownFrame: (id: string) => toFrame(engine.shownRectOf(id)),
    restingFrame: (id: string) => toFrame(engine.rectOf(id)),
    /** Lets an element start its way to its place from somewhere else. */
    showAt(id: string, frame: CanvasRect) {
      engine.showAt(id, toRect(frame));
    },
  };
}
