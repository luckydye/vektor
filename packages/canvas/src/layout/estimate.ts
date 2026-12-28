import {
  type Compiled,
  fraction,
  type GridPlan,
  isFilled,
  type LayoutNode,
  mainAxis,
  nodeOf,
  paddings,
  trackOf,
} from "./compile.ts";
import type { LayoutRule } from "./constraint.ts";
import { AXES, type Axis } from "./element.ts";
import { contentHeight, wrapItems } from "./problem.ts";

type Span = [start: number, size: number];

const sum = (values: readonly number[]) =>
  values.reduce((total, value) => total + value, 0);
const withGaps = (sizes: readonly number[], gap: number) =>
  sum(sizes) + gap * (sizes.length - 1);
const clamp = (value: number, min: number, max: number) =>
  Math.min(Math.max(value, min), max);

/**
 * Shares out what `sizes` leave of `available`, within `limits`. Returns the resulting sizes and
 * the space given and taken per unit of flexibility, which is what a share measures.
 */
function distribute(
  preferred: readonly number[],
  limits: readonly (readonly [number, number])[],
  flexibility: (index: number, grows: boolean) => number,
  available: number,
): { sizes: number[]; given: number; taken: number } {
  let sizes = [...preferred];
  const grows = available > sum(preferred);
  let flexible = new Set([...sizes.keys()].filter((i) => flexibility(i, grows) > 0));
  let unit = 0;
  // Every round but the last removes at least one size, which stays at its limit.
  while (flexible.size > 0) {
    const occupied = sizes.reduce(
      (total, size, i) => total + (flexible.has(i) ? preferred[i] : size),
      0,
    );
    const weights = [...flexible].map((i) => flexibility(i, grows));
    unit = (available - occupied) / sum(weights);
    for (const i of flexible) sizes[i] = preferred[i] + unit * flexibility(i, grows);
    const within = new Set(
      [...flexible].filter((i) => sizes[i] >= limits[i][0] && sizes[i] <= limits[i][1]),
    );
    if (within.size === flexible.size) break;
    flexible = within;
    sizes = sizes.map((size, i) => clamp(size, ...limits[i]));
  }
  return { sizes, given: Math.max(unit, 0), taken: Math.max(-unit, 0) };
}

/**
 * A rough layout in two passes over the tree, for the solver to start from: a close start saves
 * most of its steps. Has one value per variable of the problem.
 */
export function estimate({ problem, roots, nodes, constraints }: Compiled): Float64Array {
  const x = new Float64Array(problem.nodeCount * 4);
  /** The size that the content of each node asks for. */
  const natural = Array.from({ length: problem.nodeCount }, (): [number, number] => [0, 0]);
  const placed = new Set<number>();
  /** Rules that place or size an element, by its edge. */
  const rules = new Map<number, LayoutRule[]>();
  for (const { rule } of constraints) {
    if (rule.kind !== "place" && rule.kind !== "proportion") continue;
    if (rule.relation !== "equal") continue;
    const edge = nodeOf(nodes, rule.a.id).index * 4 + rule.a.axis;
    rules.set(edge, [...(rules.get(edge) ?? []), rule]);
  }

  const put = (index: number, axis: Axis, [start, size]: Span) => {
    const edge = index * 4 + axis;
    x[edge] = start;
    x[edge + 2] = start + size;
    placed.add(edge);
  };
  const spanOf = (index: number, axis: Axis): Span | null => {
    const edge = index * 4 + axis;
    return placed.has(edge) ? [x[edge], x[edge + 2] - x[edge]] : null;
  };
  const putShare = (share: number, given: number, taken: number) =>
    x.set([0, 0, given, taken], share * 4);

  const flowOf = (node: LayoutNode) => {
    const span = spanOf(node.index, 0);
    if (!node.flow || !span) throw new Error("Widths come before heights");
    return "content" in node.flow
      ? { positions: [], height: contentHeight(node.flow, span[1]) }
      : wrapItems(node.flow, span[1], (item) => natural[item]);
  };

  /** The tracks of a grid with the size of their content, before fractions are shared out. */
  const trackSizes = (node: LayoutNode, grid: GridPlan, axis: Axis): number[] => {
    const tracks = grid.tracks[axis];
    const sizes = tracks.map((track) => (typeof track === "number" ? track : 0));
    for (const [i, child] of node.children.entries()) {
      const track = trackOf(grid, i, axis);
      if (typeof tracks[track] !== "number") {
        sizes[track] = Math.max(sizes[track], natural[child.index][axis]);
      }
    }
    return sizes;
  };

  const contentSize = (node: LayoutNode, sizes: readonly number[], axis: Axis): number => {
    const { layout, content } = node.element;
    const [before, after] = paddings(node.element, axis);
    if (content) {
      return axis === 0 ? content.width + before + after : flowOf(node).height;
    }
    if (sizes.length === 0) return before + after;
    if (layout.kind === "wrap" && axis === 1) return flowOf(node).height;
    if (layout.kind === "free") {
      const ends = node.children.map(({ element }, i) => {
        const hold = element.hold[axis];
        switch (hold.to) {
          case "position":
            return sizes[i] + element.position[axis];
          case "center":
            return sizes[i] + before + 2 * Math.abs(hold.distance);
          case "stretch":
            return sizes[i] + before + hold.start + hold.end;
          default:
            return sizes[i] + before + hold.distance;
        }
      });
      return Math.max(0, ...ends) + after;
    }
    if (node.grid) {
      const tracks = trackSizes(node, node.grid, axis);
      return withGaps(tracks, layout.gap) + before + after;
    }
    const isMain = mainAxis(layout) === axis;
    return (isMain ? withGaps(sizes, layout.gap) : Math.max(...sizes)) + before + after;
  };

  const measure = (node: LayoutNode, axis: Axis): number => {
    const sizes = node.children.map((child) => measure(child, axis));
    const { preferred, min, max } = node.element.size[axis];
    let size = 0;
    if (typeof preferred === "number") size = preferred;
    else if (preferred !== "any") size = contentSize(node, sizes, axis);
    size = clamp(size, min, max);
    natural[node.index][axis] = size;
    return size;
  };

  /**
   * Where rules put a child that has no size or position of its own. Those about elements that
   * have no place yet are left to the solver.
   */
  const followRules = (node: LayoutNode, axis: Axis, [start, size]: Span): Span => {
    const { element, index } = node;
    const places: [at: number, value: number][] = [];
    for (const rule of rules.get(index * 4 + axis) ?? []) {
      if (rule.kind === "proportion" && element.size[axis].preferred === "any") {
        const span = spanOf(nodeOf(nodes, rule.b.id).index, rule.b.axis);
        if (span) size = rule.ratio * span[1] + rule.offset;
      }
      if (rule.kind === "place" && element.material.stiffness === 0) {
        const span = spanOf(nodeOf(nodes, rule.b.id).index, rule.b.axis);
        if (span) places.push([rule.a.at, span[0] + span[1] * rule.b.at + rule.offset]);
      }
    }
    if (places.length === 1) {
      start = places[0][1] - places[0][0] * size;
    } else if (places.length > 1 && places[0][0] !== places[1][0]) {
      const [[a, first], [b, second]] = places;
      size = (second - first) / (b - a);
      start = first - a * size;
    }
    return [start, Math.max(size, 0)];
  };

  const arrangeFree = (node: LayoutNode, axis: Axis, [start, size]: Span) => {
    const [before, after] = paddings(node.element, axis);
    const low = start + before;
    const high = start + size - after;
    const isLoose = ({ element }: LayoutNode) => element.material.stiffness === 0;
    // Loose children may follow the others.
    const ordered = [
      ...node.children.filter((child) => !isLoose(child)),
      ...node.children.filter(isLoose),
    ];
    for (const child of ordered) {
      const own = natural[child.index][axis];
      const hold = child.element.hold[axis];
      const spanFor = (): Span => {
        switch (hold.to) {
          case "position":
            return [start + child.element.position[axis], own];
          case "start":
            return [low + hold.distance, own];
          case "center":
            return [(low + high - own) / 2 + hold.distance, own];
          case "end":
            return [high - hold.distance - own, own];
          case "stretch":
            return [low + hold.start, high - hold.end - low - hold.start];
        }
      };
      arrange(child, axis, followRules(child, axis, spanFor()));
    }
  };

  /** Start and size of every child, from the inside of the padding. */
  const childSpans = (node: LayoutNode, axis: Axis, size: number): Span[] => {
    const { children } = node;
    const { layout } = node.element;
    const own = children.map(
      (child) => followRules(child, axis, [0, natural[child.index][axis]])[1],
    );
    if (layout.kind === "wrap") {
      const before = node.element.padding[axis];
      return flowOf(node).positions.map((position, i) => [position[axis] - before, own[i]]);
    }
    if (layout.kind === "grid" && node.grid) {
      const grid = node.grid;
      const fractions = grid.tracks[axis].map(fraction);
      const { sizes, given, taken } = distribute(
        trackSizes(node, grid, axis).map((track, i) => (fractions[i] > 0 ? 0 : track)),
        fractions.map(() => [0, Number.POSITIVE_INFINITY]),
        (i) => fractions[i],
        size - layout.gap * (fractions.length - 1),
      );
      let at = 0;
      const starts = sizes.map((track) => {
        const start = at;
        at += track + layout.gap;
        return start;
      });
      const origin = x[node.index * 4 + axis] + node.element.padding[axis];
      for (const [i, track] of sizes.entries()) {
        put(grid.first + i, axis, [origin + starts[i], track]);
      }
      const share = grid.shares[axis];
      if (share !== null) putShare(share, given, taken);
      return children.map((child, i) => {
        const track = trackOf(grid, i, axis);
        const isStretched = child.element.size[axis].preferred === "content";
        return [
          starts[track],
          isStretched ? sizes[track] : Math.min(own[i], sizes[track]),
        ];
      });
    }
    if (layout.kind !== "row" && layout.kind !== "column") {
      throw new Error(`"${node.element.id}" does not arrange its children`);
    }
    if (mainAxis(layout) !== axis) {
      return children.map(({ element }, i): Span => {
        const { preferred } = element.size[axis];
        if (preferred === "content") return [0, size];
        // Text would rather wrap than stick out.
        const wraps = axis === 0 && preferred === "hug";
        const length = wraps ? Math.min(own[i], size) : own[i];
        if (layout.align === "center") return [(size - length) / 2, length];
        return [layout.align === "end" ? size - length : 0, length];
      });
    }
    const available = size - layout.gap * (children.length - 1);
    const { sizes, given, taken } = distribute(
      own.map((length, i) =>
        !children[i].element.content && isFilled(children[i], axis) ? 0 : length,
      ),
      children.map(({ element }) => [element.size[axis].min, element.size[axis].max]),
      (i, grows) => children[i].element.material[grows ? "expansion" : "compliance"],
      available,
    );
    if (node.share !== null) putShare(node.share, given, taken);
    const free = available - sum(sizes);
    let at = 0;
    let between = layout.gap;
    if (layout.justify === "center") at = free / 2;
    if (layout.justify === "end") at = free;
    if (layout.justify === "space-between") {
      between += Math.max(free, 0) / Math.max(children.length - 1, 1);
    }
    return sizes.map((length) => {
      const span: Span = [at, length];
      at += length + between;
      return span;
    });
  };

  const arrange = (node: LayoutNode, axis: Axis, span: Span) => {
    put(node.index, axis, span);
    if (node.children.length === 0) return;
    if (node.element.layout.kind === "free") {
      arrangeFree(node, axis, span);
      return;
    }
    const [before, after] = paddings(node.element, axis);
    const spans = childSpans(node, axis, span[1] - before - after);
    for (const [i, child] of node.children.entries()) {
      const [at, size] = spans[i];
      arrange(child, axis, [span[0] + before + at, Math.max(size, 0)]);
    }
  };

  // Heights follow from widths, because text wraps.
  for (const axis of AXES) {
    for (const root of roots) {
      arrange(root, axis, [root.element.position[axis], measure(root, axis)]);
    }
  }
  return x;
}
