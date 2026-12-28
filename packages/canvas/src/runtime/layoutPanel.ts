import {
  DEFAULT_LAYOUT,
  DEFAULT_PADDING,
  holdOf,
  isPinned,
  layoutOf,
  layoutOrderOf,
  layoutRules,
  limitsOf,
  motionOf,
  paddingOf,
  type ShapeLayout,
  type ShapeLimits,
  type Sides,
  sizingOf,
} from "#canvas-lib/document/shapeLayout.ts";
import type { CanvasRect } from "#canvas-lib/geometry.ts";
import type { LayoutRule } from "#canvas-lib/layout/constraint.ts";
import {
  AXES,
  type Axis,
  type LayoutHold,
  type LayoutMaterial,
} from "#canvas-lib/layout/element.ts";
import type { createAutoLayout } from "./autoLayout.ts";
import type { CanvasFrame, CanvasShape } from "./extensionApi.ts";

export type CanvasSizing = "fixed" | "fit" | "fill";

export type CanvasConnection =
  | { kind: "align"; axis: Axis; at: 0 | 0.5 | 1 }
  | { kind: "match"; axis: Axis }
  | { kind: "distance" }
  | { kind: "separate" };

export interface CanvasLayoutPanel {
  size: readonly [width: number, height: number];
  /** Null while several elements are selected, which can only be connected. */
  element: {
    id: string;
    sizing: readonly { current: CanvasSizing; options: readonly CanvasSizing[] }[];
    /** Where it holds on to a container that leaves its children where they are. */
    hold: readonly LayoutHold["to"][] | null;
    limits: readonly ShapeLimits[];
    /** Null if its type decides whether it keeps its proportions. */
    keepsRatio: boolean | null;
    isPinned: boolean;
    motion: Pick<LayoutMaterial, "mass" | "damping">;
    /** Null for elements that cannot contain others. */
    container: {
      layout: ShapeLayout | null;
      padding: Sides;
      clips: boolean;
      /** Whether all children are as large across a row or column as the space allows. */
      isStretched: boolean;
    } | null;
    rules: readonly CanvasLayoutRule[];
  } | null;
}

export interface CanvasLayoutRule {
  owner: string;
  index: number;
  kind: "align" | "distance" | "width" | "height" | "separate";
  /** The name of the element at the other end. */
  other: string;
  isViolated: boolean;
}

interface LayoutPanelOptions {
  autoLayout: ReturnType<typeof createAutoLayout>;
  /** The selected elements, in the order they were selected in. */
  selected(): readonly CanvasShape[];
  shape(id: string): CanvasShape;
  bounds(shape: CanvasShape): CanvasRect;
  isContainer(shape: CanvasShape): boolean;
  hasOwnRatio(shape: CanvasShape): boolean;
  nameOf(shape: CanvasShape): string;
  /** What lies in a section, without what lies in other sections inside of it. */
  contents(section: CanvasShape): readonly CanvasShape[];
  /** Creates a section and returns its id. */
  createContainer(
    frame: Omit<CanvasFrame, "rotation">,
    data: Record<string, unknown>,
  ): string;
  select(id: string): void;
  patch(id: string, data: Record<string, unknown>): void;
  setFrame(id: string, frame: Partial<CanvasFrame>): void;
  transact(write: () => void): void;
}

/** A height that follows the width of the same element. */
const isRatio = (rule: LayoutRule) =>
  rule.kind === "proportion" && rule.a.id === rule.b.id;

export const hasFixedRatio = (shape: CanvasShape) => layoutRules(shape.data).some(isRatio);

/** Lines of text run from left to right and top to bottom, and so do elements. */
function readingOrder(
  shapes: readonly CanvasShape[],
  kind: ShapeLayout["kind"],
  bounds: (shape: CanvasShape) => CanvasRect,
): CanvasShape[] {
  const items = shapes.map((shape) => {
    const { x, y, width, height } = bounds(shape);
    return { shape, x: x + width / 2, y: y + height / 2, bottom: y + height };
  });
  if (kind === "row") items.sort((a, b) => a.x - b.x);
  else items.sort((a, b) => a.y - b.y);
  if (kind === "row" || kind === "column") return items.map(({ shape }) => shape);
  const lines: (typeof items)[] = [];
  for (const item of items) {
    const line = lines.at(-1);
    if (line && item.y < line[0].bottom) line.push(item);
    else lines.push([item]);
  }
  return lines.flatMap((line) => line.sort((a, b) => a.x - b.x)).map(({ shape }) => shape);
}

/** What the layout card shows of the selection, and the changes it can make. */
export function createLayoutPanel(options: LayoutPanelOptions) {
  const { autoLayout, bounds, patch } = options;

  function selection(): CanvasShape[] {
    return options
      .selected()
      .filter((shape) => autoLayout.isArrangeable(shape) && !shape.locked);
  }

  /** The one element that is being changed. */
  function target(): CanvasShape {
    const shapes = selection();
    if (shapes.length !== 1) throw new Error("The layout of one element can be changed");
    return shapes[0];
  }

  const nameOfSizing = (shape: CanvasShape, axis: Axis): CanvasSizing => {
    const sizing = autoLayout.sizingIn(shape, axis);
    return typeof sizing === "number" ? "fill" : sizing;
  };

  function rulesFor(shape: CanvasShape): CanvasLayoutRule[] {
    return autoLayout.rulesOf(new Set([shape.id])).flatMap(({ owner, index, rule }) => {
      if (isRatio(rule) || !("a" in rule || rule.kind === "separate")) return [];
      const ids = "ids" in rule ? rule.ids : "b" in rule ? [rule.a.id, rule.b.id] : [];
      const other = ids.find((id) => id !== shape.id);
      if (other === undefined) return [];
      const kind = (): CanvasLayoutRule["kind"] => {
        if (rule.kind === "separate") return "separate";
        if (rule.kind === "proportion") return rule.a.axis === 0 ? "width" : "height";
        return rule.kind === "place" && rule.offset === 0 ? "align" : "distance";
      };
      return [
        {
          owner,
          index,
          kind: kind(),
          other: options.nameOf(options.shape(other)),
          isViolated: autoLayout.violation(rule) > 0.5,
        },
      ];
    });
  }

  function describe(): CanvasLayoutPanel | null {
    const shapes = selection();
    if (shapes.length === 0 || shapes.length !== options.selected().length) return null;
    const boxes = shapes.map(bounds);
    const left = Math.min(...boxes.map((box) => box.x));
    const top = Math.min(...boxes.map((box) => box.y));
    const size = [
      Math.max(...boxes.map((box) => box.x + box.width)) - left,
      Math.max(...boxes.map((box) => box.y + box.height)) - top,
    ].map(Math.round) as [number, number];
    if (shapes.length > 1) return { size, element: null };

    const [shape] = shapes;
    const { data } = shape;
    const parent = autoLayout.parentOf(shape.id);
    return {
      size,
      element: {
        id: shape.id,
        sizing: AXES.map((axis) => ({
          current: nameOfSizing(shape, axis),
          options: autoLayout.sizingOptions(shape, axis),
        })),
        hold:
          parent === null || autoLayout.isPlaced(shape.id)
            ? null
            : holdOf(data).map(({ to }) => to),
        limits: limitsOf(data),
        keepsRatio: options.hasOwnRatio(shape) ? null : hasFixedRatio(shape),
        isPinned: isPinned(data),
        motion: motionOf(data),
        container: options.isContainer(shape)
          ? {
              layout: layoutOf(data),
              padding: paddingOf(data),
              clips: data.clip === true,
              isStretched: isStretched(shape),
            }
          : null,
        rules: rulesFor(shape),
      },
    };
  }

  function crossAxisOf(section: CanvasShape): Axis | null {
    const kind = layoutOf(section.data)?.kind;
    if (kind === "row") return 1;
    return kind === "column" ? 0 : null;
  }

  const stretchable = (section: CanvasShape, axis: Axis) =>
    autoLayout
      .childrenOf(section.id)
      .map(options.shape)
      .filter((shape) => autoLayout.sizingOptions(shape, axis).includes("fill"));

  function isStretched(section: CanvasShape): boolean {
    const axis = crossAxisOf(section);
    if (axis === null) return false;
    const children = stretchable(section, axis);
    return (
      children.length > 0 &&
      children.every((shape) => nameOfSizing(shape, axis) === "fill")
    );
  }

  function setStretched(isOn: boolean) {
    const section = target();
    const axis = crossAxisOf(section);
    if (axis === null) throw new Error("Only rows and columns stretch their children");
    options.transact(() => {
      for (const shape of stretchable(section, axis)) {
        const fits = autoLayout.sizingOptions(shape, axis).includes("fit");
        patch(shape.id, {
          layoutSize: sizingOf(shape.data).map((sizing, at) => {
            if (at !== axis) return sizing;
            return isOn ? 1 : fits ? "fit" : "fixed";
          }),
        });
      }
    });
  }

  /** Puts the selected elements into a new section that arranges them. */
  function wrap(kind: ShapeLayout["kind"]) {
    const shapes = readingOrder(selection(), kind, bounds);
    const boxes = shapes.map(bounds);
    const [left, top, right, bottom] = DEFAULT_PADDING;
    const x = Math.min(...boxes.map((box) => box.x)) - left;
    const y = Math.min(...boxes.map((box) => box.y)) - top;
    const parents = new Set(shapes.map((shape) => autoLayout.parentOf(shape.id)));
    const [parent] = parents;
    let id = "";
    options.transact(() => {
      const isLine = kind === "row" || kind === "column";
      id = options.createContainer(
        {
          x,
          y,
          width: Math.max(...boxes.map((box) => box.x + box.width)) + right - x,
          height: Math.max(...boxes.map((box) => box.y + box.height)) + bottom - y,
        },
        {
          layout: { ...DEFAULT_LAYOUT, kind },
          layoutSize: isLine ? ["fit", "fit"] : ["fixed", kind === "free" ? "fixed" : "fit"],
          // Within a layout the section takes the place of what it is put around.
          ...(parents.size === 1 &&
            parent !== null && {
              layoutParent: parent,
              layoutOrder: Math.min(...shapes.map((shape) => layoutOrderOf(shape.data))),
            }),
        },
      );
      for (const [layoutOrder, shape] of shapes.entries()) {
        patch(shape.id, {
          layoutParent: id,
          layoutOrder,
          layoutHold: null,
          layoutSize: sizingOf(shape.data).map((sizing) =>
            typeof sizing === "number" ? "fixed" : sizing,
          ),
        });
      }
    });
    options.select(id);
  }

  /** Changes how a child of a free container holds on to it on one axis. */
  function hold(shape: CanvasShape, axis: Axis, to: LayoutHold["to"]) {
    const parent = autoLayout.parentOf(shape.id);
    if (parent === null) throw new Error(`${shape.id} has no container to hold on to`);
    const targets: [LayoutHold["to"], LayoutHold["to"]] = [
      holdOf(shape.data)[0].to,
      holdOf(shape.data)[1].to,
    ];
    targets[axis] = to;
    patch(shape.id, {
      layoutHold: autoLayout.holdAt(autoLayout.restingFrame(shape.id), parent, targets),
    });
  }

  function setSizing(axis: Axis, to: CanvasSizing) {
    const shape = target();
    const isFree =
      autoLayout.parentOf(shape.id) !== null && !autoLayout.isPlaced(shape.id);
    options.transact(() => {
      patch(shape.id, {
        layoutSize: sizingOf(shape.data).map((sizing, at) => {
          if (at !== axis) return sizing;
          return to === "fill" ? 1 : to;
        }),
      });
      const isStretched = holdOf(shape.data)[axis].to === "stretch";
      if (isFree && to === "fill") {
        patch(shape.id, {
          layoutHold: holdOf(shape.data).map((own, at) =>
            at === axis ? { to: "stretch", start: 0, end: 0 } : own,
          ),
        });
      } else if (isFree && isStretched) hold(shape, axis, "start");
    });
  }

  function setHold(axis: Axis, to: LayoutHold["to"]) {
    const shape = target();
    options.transact(() => {
      hold(shape, axis, to);
      const isFilling = typeof sizingOf(shape.data)[axis] === "number";
      if (isFilling === (to === "stretch")) return;
      patch(shape.id, {
        layoutSize: sizingOf(shape.data).map((sizing, at) => {
          if (at !== axis) return sizing;
          return to === "stretch" ? 1 : "fixed";
        }),
      });
    });
  }

  function setLayoutKind(kind: ShapeLayout["kind"]) {
    const section = target();
    const before = layoutOf(section.data);
    if (before?.kind === kind) return;
    const children = autoLayout.childrenOf(section.id).map(options.shape);
    options.transact(() => {
      patch(section.id, { layout: { ...(before ?? DEFAULT_LAYOUT), kind } });
      // An order only shows once the layout has one, so it starts out as what is seen.
      const isOrdered = before !== null && before.kind !== "free";
      if (!isOrdered) {
        const loose = options
          .contents(section)
          .filter(
            (shape) =>
              autoLayout.isArrangeable(shape) && autoLayout.parentOf(shape.id) === null,
          );
        for (const [layoutOrder, shape] of readingOrder(
          [...children, ...loose],
          kind,
          bounds,
        ).entries()) {
          patch(shape.id, { layoutOrder, layoutParent: section.id });
        }
      }
      if (before !== null || kind === "free") return;
      const width = kind === "row" || kind === "column" ? "fit" : "fixed";
      patch(section.id, { layoutSize: [width, "fit"] });
    });
  }

  /** Leaves everything where it is, from then on without a layout. */
  function removeLayout() {
    const section = target();
    options.transact(() => {
      patch(section.id, {
        layout: null,
        layoutSize: sizingOf(section.data).map((size) => (size === "fit" ? "fixed" : size)),
      });
      for (const id of autoLayout.childrenOf(section.id)) {
        patch(id, {
          layoutParent: null,
          layoutHold: null,
          layoutSize: sizingOf(options.shape(id).data).map((size) =>
            typeof size === "number" ? "fixed" : size,
          ),
        });
      }
    });
  }

  function setLayout(change: Partial<Omit<ShapeLayout, "kind">>) {
    const { id, data } = target();
    const layout = layoutOf(data);
    if (!layout) throw new Error(`Section ${id} has no layout to change`);
    options.transact(() => patch(id, { layout: { ...layout, ...change } }));
  }

  /** Changes the given sides, 0 to 3 from the left clockwise. */
  function setPadding(sides: readonly number[], value: number) {
    const { id, data } = target();
    const padding = paddingOf(data).map((side, at) =>
      sides.includes(at) ? Math.max(0, value) : side,
    );
    options.transact(() => patch(id, { layoutPadding: padding }));
  }

  /** Null removes the limit. */
  function setLimit(axis: Axis, end: 0 | 1, value: number | null) {
    const { id, data } = target();
    const limits = limitsOf(data).map((own, at) => {
      if (at !== axis) return own;
      return end === 0 ? [Math.max(0, value ?? 0), own[1]] : [own[0], value];
    });
    options.transact(() => patch(id, { layoutLimits: limits }));
  }

  function setRatioKept(isKept: boolean) {
    const shape = target();
    const { width, height } = bounds(shape);
    const others = layoutRules(shape.data).filter((rule) => !isRatio(rule));
    const ratio: LayoutRule = {
      kind: "proportion",
      a: { id: shape.id, axis: 1 },
      b: { id: shape.id, axis: 0 },
      ratio: height / width,
      offset: 0,
      relation: "equal",
    };
    options.transact(() =>
      patch(shape.id, { layoutRules: isKept ? [...others, ratio] : others }),
    );
  }

  function removeRule(owner: string, index: number) {
    const rules = layoutRules(options.shape(owner).data);
    options.transact(() =>
      patch(owner, { layoutRules: rules.filter((_, at) => at !== index) }),
    );
  }

  /** Makes all others depend on the element that was selected first. */
  function connect(connection: CanvasConnection) {
    const [first, ...others] = selection();
    const origin = bounds(first);
    options.transact(() => {
      for (const shape of others) {
        const own = bounds(shape);
        const place = (axis: Axis, at: number, offset: number): LayoutRule => ({
          kind: "place",
          a: { id: shape.id, axis, at },
          b: { id: first.id, axis, at },
          offset,
          relation: "equal",
        });
        const added = (): LayoutRule[] => {
          switch (connection.kind) {
            case "align":
              return [place(connection.axis, connection.at, 0)];
            case "distance":
              return [place(0, 0, own.x - origin.x), place(1, 0, own.y - origin.y)];
            case "match":
              return [
                {
                  kind: "proportion",
                  a: { id: shape.id, axis: connection.axis },
                  b: { id: first.id, axis: connection.axis },
                  ratio: 1,
                  offset: 0,
                  relation: "equal",
                },
              ];
            case "separate":
              return [{ kind: "separate", ids: [shape.id, first.id], gap: 12 }];
          }
        };
        const rules = added();
        // A new rule takes the place of those that say something else about the same.
        const isReplaced = (rule: LayoutRule) =>
          rules.some((next) => {
            if (next.kind !== rule.kind) return false;
            if (next.kind === "separate" && rule.kind === "separate") {
              return next.ids.every((id) => rule.ids.includes(id));
            }
            return (
              "b" in next &&
              "b" in rule &&
              next.a.axis === rule.a.axis &&
              next.b.id === rule.b.id
            );
          });
        const kept = layoutRules(shape.data).filter((rule) => !isReplaced(rule));
        patch(shape.id, { layoutRules: [...kept, ...rules] });
      }
    });
  }

  return {
    describe,
    commands: {
      setSizing,
      setSize(axis: Axis, size: number) {
        const value = Math.max(1, Math.round(size));
        options.setFrame(target().id, axis === 0 ? { width: value } : { height: value });
      },
      setHold,
      setLayoutKind,
      setStretched,
      wrap,
      removeLayout,
      setLayout,
      setPadding,
      setClip(clip: boolean) {
        options.transact(() => patch(target().id, { clip }));
      },
      setLimit,
      setRatioKept,
      setPinned(layoutPinned: boolean) {
        options.transact(() => patch(target().id, { layoutPinned }));
      },
      setMotion(change: Partial<Pick<LayoutMaterial, "mass" | "damping">>) {
        const { id, data } = target();
        options.transact(() =>
          patch(id, { layoutMotion: { ...motionOf(data), ...change } }),
        );
      },
      removeRule,
      connect,
    },
  };
}
