import {
  addCenter,
  addConstraint,
  addEqualGap,
  type LayoutConstraint,
} from "./constraint.ts";
import {
  AXES,
  type Axis,
  type LayoutElement,
  type LayoutMode,
  type LayoutTrack,
} from "./element.ts";
import {
  elastic,
  type Flow,
  lengthOf,
  minus,
  Problem,
  pointOf,
  type Relation,
  REQUIRED,
  type Strength,
  type Terms,
  yielding,
} from "./problem.ts";

// The forces rank competing intents: a stronger one always wins against a weaker one.
/** Content staying inside its container. Beyond this it overflows. */
const CONTAIN = yielding(1e5);
/** Content keeping its longest word intact. */
const KEEP_WORDS = yielding(5e4);
/** Content staying unwrapped inside a container that hugs it. */
const KEEP_UNWRAPPED = yielding(2e4);
/** A container closing around its content. */
const HUG = elastic(1 / 10);
/** Growing into free space. Beyond this the space stays empty. */
const FILL = yielding(300);
/**
 * Force per pixel and unit of flexibility that keeps a share at zero when nothing asks for it.
 * Tiny, so that flexible content does not pull on the containers around it.
 */
const SHARE_FORCE = 1e-4;
/**
 * Scales how strongly children keep their place in a container that is sized from outside, so that
 * they follow its size instead of resisting it.
 */
const PLACE_FORCE = 1e-4;

export interface GridPlan {
  /** Columns, then rows, including those that only exist because a child is placed there. */
  tracks: [readonly LayoutTrack[], readonly LayoutTrack[]];
  /** Node `first + i` spans column `i` on x and row `i` on y. */
  first: number;
  shares: [number | null, number | null];
}

export interface LayoutNode {
  element: LayoutElement;
  index: number;
  parent: LayoutNode | null;
  children: LayoutNode[];
  /** Its width is the space given per unit of expansion, its height that taken per compliance. */
  share: number | null;
  flow: Flow | null;
  grid: GridPlan | null;
}

export interface Compiled {
  problem: Problem;
  roots: LayoutNode[];
  /** Parents come before their children. */
  nodes: Map<string, LayoutNode>;
  constraints: readonly LayoutConstraint[];
}

export function mainAxis(layout: LayoutMode): Axis | null {
  if (layout.kind === "row") return 0;
  return layout.kind === "column" ? 1 : null;
}

export function crossAxis(axis: Axis): Axis {
  return axis === 0 ? 1 : 0;
}

export function paddings(element: LayoutElement, axis: Axis): [number, number] {
  return [element.padding[axis], element.padding[axis + 2]];
}

export function fraction(track: LayoutTrack): number {
  return typeof track === "object" ? track.fr : 0;
}

/** Whether the parent decides the size on this axis instead of the content. */
export function isFilled({ element, parent }: LayoutNode, axis: Axis): boolean {
  if (!parent || element.size[axis].preferred !== "content") return false;
  const layout = parent.element.layout;
  switch (layout.kind) {
    case "free":
      return element.hold[axis].to === "stretch";
    case "wrap":
      return false;
    case "grid":
      return true;
    case "row":
    case "column":
      return mainAxis(layout) !== axis || element.material.expansion > 0;
  }
}

export function isHugging(node: LayoutNode, axis: Axis): boolean {
  const { preferred } = node.element.size[axis];
  return preferred === "hug" || (preferred === "content" && !isFilled(node, axis));
}

/** Whether the size of the parent on this axis comes from its children. */
function followsContent({ parent }: LayoutNode, axis: Axis): boolean {
  if (!parent) return false;
  const { layout } = parent.element;
  if (layout.kind === "grid") {
    if ((axis === 0 ? layout.columns : layout.rows).includes("content")) return true;
  }
  return (
    isHugging(parent, axis) || (isFilled(parent, axis) && followsContent(parent, axis))
  );
}

function checkNode(node: LayoutNode) {
  const { id, material, size, layout, content, children } = node.element;
  const fail = (reason: string): never => {
    throw new Error(`Layout element "${id}" ${reason}`);
  };
  const { stiffness, compliance, expansion, damping, mass } = material;
  if (![stiffness, compliance, expansion, damping].every((value) => value >= 0)) {
    fail("has a negative material property");
  }
  if (!(mass > 0)) fail("needs a mass above zero");
  if (size.some(({ min, max }) => !(min <= max))) {
    fail("has a minimum size above its maximum");
  }
  if (content && children.length > 0) fail("cannot have both content and children");
  if (layout.kind === "wrap" && isHugging(node, 0)) {
    fail("wraps its children, so it needs a width of its own");
  }
  if (layout.kind === "grid" && layout.columns.length === 0) {
    fail("is a grid without columns");
  }
}

/** Guides that all flexible children or tracks of a container follow. */
function addShare(problem: Problem, totals: readonly [number, number]): number {
  const share = problem.addNode();
  for (const axis of AXES) {
    problem.add(lengthOf(share, axis), "atLeast", 0, REQUIRED);
    // Relative to the total, so that the pull is the same for any number of children.
    const pull = SHARE_FORCE * (totals[axis] || 1);
    problem.add(lengthOf(share, axis), "equal", 0, elastic(1 / pull));
  }
  return share;
}

function positionStrength({ material }: LayoutElement): Strength | null {
  if (material.stiffness === 0) return null;
  return material.stiffness === Number.POSITIVE_INFINITY
    ? REQUIRED
    : elastic(1 / material.stiffness);
}

function compileSize(problem: Problem, node: LayoutNode) {
  const { element, parent } = node;
  const { material, content } = element;

  for (const axis of AXES) {
    const { preferred, min, max } = element.size[axis];
    const length = lengthOf(node.index, axis);
    problem.add(length, "atLeast", min, REQUIRED);
    if (Number.isFinite(max)) problem.add(length, "atMost", max, REQUIRED);

    const share =
      parent && mainAxis(parent.element.layout) === axis ? parent.share : null;
    const shrinkTo = (value: number, compliance: number) => {
      if (compliance === 0) problem.add(length, "atLeast", value, REQUIRED);
      else {
        const terms =
          share === null ? length : minus(length, lengthOf(share, 1), -compliance);
        problem.add(terms, "atLeast", value, elastic(compliance));
      }
    };
    const growFrom = (value: number) => {
      const { expansion } = material;
      if (expansion === 0) problem.add(length, "atMost", value, REQUIRED);
      else {
        const terms =
          share === null ? length : minus(length, lengthOf(share, 0), expansion);
        problem.add(terms, "atMost", value, elastic(expansion));
      }
    };

    if (preferred === "any") continue;
    if (typeof preferred === "number") {
      const value = Math.min(Math.max(preferred, min), max);
      // Like CSS, only the main axis of a row or column squeezes its children.
      const canShrink =
        share !== null || !parent || parent.element.layout.kind === "free";
      shrinkTo(value, canShrink ? material.compliance : 0);
      growFrom(value);
    } else if (content) {
      // Its height comes from the flow below.
      if (axis === 1) continue;
      const [before, after] = paddings(element, axis);
      const natural = content.width + before + after;
      if (!isFilled(node, axis) || share !== null) {
        shrinkTo(natural, material.compliance);
        growFrom(natural);
      } else if (material.compliance === 0) {
        shrinkTo(natural, 0);
      } else if (followsContent(node, axis)) {
        problem.add(length, "atLeast", natural, KEEP_UNWRAPPED);
      }
      if (material.compliance > 0) {
        problem.add(length, "atLeast", content.minWidth + before + after, KEEP_WORDS);
      }
    } else if (isFilled(node, axis)) {
      if (share !== null) growFrom(0);
    } else {
      const { kind } = element.layout;
      const isTight =
        node.children.length > 0 &&
        (mainAxis(element.layout) === axis ||
          kind === "grid" ||
          (kind === "wrap" && axis === 1));
      if (!isTight) problem.add(length, "equal", 0, HUG);
    }
  }

  if (content) {
    node.flow = {
      node: node.index,
      padding: element.padding,
      heightRow: addHeightRow(problem, node),
      content,
    };
    problem.flows.push(node.flow);
  }
}

/** Ties the height of a node to its flow. */
function addHeightRow(problem: Problem, node: LayoutNode): number {
  const length = lengthOf(node.index, 1);
  return isHugging(node, 1)
    ? problem.add(length, "equal", 0, REQUIRED)
    : problem.add(length, "atLeast", 0, CONTAIN);
}

function compileFree(problem: Problem, node: LayoutNode) {
  for (const child of node.children) {
    for (const axis of AXES) {
      const [before, after] = paddings(node.element, axis);
      const keep = (
        at: number,
        offset: number,
        strength: Strength,
        relation: Relation = "equal",
      ) => {
        const terms = minus(
          pointOf(child.index, axis, at),
          pointOf(node.index, axis, at),
        );
        problem.add(terms, relation, offset, strength);
      };
      const hold = child.element.hold[axis];
      switch (hold.to) {
        case "position": {
          const strength = positionStrength(child.element);
          if (!strength) break;
          const soft = elastic(strength.compliance / PLACE_FORCE);
          const isRigid = strength === REQUIRED || followsContent(child, axis);
          keep(0, child.element.position[axis], isRigid ? strength : soft);
          break;
        }
        case "start":
          keep(0, before + hold.distance, REQUIRED);
          break;
        case "center":
          keep(0.5, (before - after) / 2 + hold.distance, REQUIRED);
          break;
        case "end":
          keep(1, -after - hold.distance, REQUIRED);
          break;
        case "stretch":
          keep(0, before + hold.start, REQUIRED);
          // Gives way if the content needs more.
          keep(1, -after - hold.end, FILL);
          break;
      }
      if (isHugging(node, axis)) {
        if (hold.to === "center" || hold.to === "end") {
          keep(0, before, CONTAIN, "atLeast");
        }
        keep(1, -after, CONTAIN, "atMost");
      }
    }
  }
}

function compileFlex(
  problem: Problem,
  node: LayoutNode,
  { gap, justify, align }: Extract<LayoutMode, { kind: "row" | "column" }>,
  main: Axis,
) {
  const { children, index } = node;
  const first = children[0].index;
  const last = children[children.length - 1].index;
  const [before, after] = paddings(node.element, main);
  const start = minus(pointOf(first, main, 0), pointOf(index, main, 0));
  const end = minus(pointOf(last, main, 1), pointOf(index, main, 1));

  if (isHugging(node, main)) {
    problem.add(start, "equal", before, REQUIRED);
    problem.add(end, "equal", -after, REQUIRED);
  } else {
    const grows = children.some((child) => child.element.material.expansion > 0);
    if (grows || justify === "space-between") {
      problem.add(start, "equal", before, FILL);
      problem.add(end, "equal", -after, FILL);
    }
    if (justify === "center") {
      problem.add(start, "atLeast", before, CONTAIN);
      problem.add(end, "atMost", -after, CONTAIN);
      const offset = (before - after) / 2;
      addCenter(problem, { first, last, container: index }, main, offset, REQUIRED);
    } else if (justify === "end") {
      problem.add(end, "equal", -after, REQUIRED);
      problem.add(start, "atLeast", before, CONTAIN);
    } else {
      problem.add(start, "equal", before, REQUIRED);
      problem.add(end, "atMost", -after, CONTAIN);
    }
  }

  const isSpread = justify === "space-between";
  for (let i = 1; i < children.length; i++) {
    const between = minus(
      pointOf(children[i].index, main, 0),
      pointOf(children[i - 1].index, main, 1),
    );
    problem.add(between, isSpread ? "atLeast" : "equal", gap, REQUIRED);
  }
  if (isSpread) {
    for (let i = 2; i < children.length; i++) {
      const [a, b, c] = children.slice(i - 2, i + 1);
      addEqualGap(problem, [a.index, b.index, c.index], main, REQUIRED);
    }
  }

  const cross = crossAxis(main);
  const [above, below] = paddings(node.element, cross);
  for (const child of children) {
    const from = (at: number): Terms =>
      minus(pointOf(child.index, cross, at), pointOf(index, cross, at));
    switch (isFilled(child, cross) ? "stretch" : align) {
      case "start":
        problem.add(from(0), "equal", above, REQUIRED);
        problem.add(from(1), "atMost", -below, CONTAIN);
        break;
      case "end":
        problem.add(from(1), "equal", -below, REQUIRED);
        problem.add(from(0), "atLeast", above, CONTAIN);
        break;
      case "center":
        problem.add(from(0.5), "equal", (above - below) / 2, REQUIRED);
        problem.add(from(1), "atMost", -below, CONTAIN);
        break;
      case "stretch":
        problem.add(from(0), "equal", above, REQUIRED);
        problem.add(from(1), "equal", -below, CONTAIN);
        break;
    }
  }
}

function compileWrap(problem: Problem, node: LayoutNode, gap: number) {
  const positionRows = problem.rows.length;
  for (const child of node.children) {
    for (const axis of AXES) {
      const offset = minus(
        pointOf(child.index, axis, 0),
        pointOf(node.index, axis, 0),
      );
      problem.add(offset, "equal", 0, REQUIRED);
    }
  }
  node.flow = {
    node: node.index,
    padding: node.element.padding,
    heightRow: addHeightRow(problem, node),
    gap,
    items: node.children.map((child) => child.index),
    positionRows,
  };
  problem.flows.push(node.flow);
}

/** Children fill the cells of a grid row by row. */
export function trackOf(grid: GridPlan, child: number, axis: Axis): number {
  const columns = grid.tracks[0].length;
  return axis === 0 ? child % columns : Math.floor(child / columns);
}

function compileGrid(
  problem: Problem,
  node: LayoutNode,
  { columns, rows, gap }: Extract<LayoutMode, { kind: "grid" }>,
) {
  const rowCount = Math.max(
    rows.length,
    Math.ceil(node.children.length / columns.length),
  );
  const allRows = Array.from({ length: rowCount }, (_, i) => rows[i] ?? "content");
  const grid: GridPlan = {
    tracks: [columns, allRows],
    first: problem.nodeCount,
    shares: [null, null],
  };
  node.grid = grid;
  for (let i = 0; i < Math.max(columns.length, rowCount); i++) problem.addNode();

  for (const axis of AXES) {
    const tracks = grid.tracks[axis];
    const [before, after] = paddings(node.element, axis);
    const total = tracks.reduce<number>((sum, track) => sum + fraction(track), 0);
    const share = total > 0 ? addShare(problem, [total, 0]) : null;
    grid.shares[axis] = share;
    for (const [i, track] of tracks.entries()) {
      const guide = grid.first + i;
      const length = lengthOf(guide, axis);
      problem.add(length, "atLeast", 0, REQUIRED);
      if (typeof track === "number") {
        problem.add(length, "equal", track, REQUIRED);
      } else if (track === "content") {
        problem.add(length, "equal", 0, HUG);
      } else {
        if (share === null || !(track.fr > 0)) {
          throw new Error(
            `Layout element "${node.element.id}" has a track without a fraction`,
          );
        }
        const terms = minus(length, lengthOf(share, 0), track.fr);
        problem.add(terms, "equal", 0, elastic(track.fr));
      }
      const start = pointOf(guide, axis, 0);
      if (i === 0) {
        problem.add(minus(start, pointOf(node.index, axis, 0)), "equal", before, REQUIRED);
      } else {
        problem.add(minus(start, pointOf(guide - 1, axis, 1)), "equal", gap, REQUIRED);
      }
    }
    const end = minus(
      pointOf(grid.first + tracks.length - 1, axis, 1),
      pointOf(node.index, axis, 1),
    );
    if (isHugging(node, axis)) {
      problem.add(end, "equal", -after, REQUIRED);
    } else {
      problem.add(end, "atMost", -after, CONTAIN);
      if (share !== null) problem.add(end, "equal", -after, FILL);
    }
  }

  for (const [i, child] of node.children.entries()) {
    for (const axis of AXES) {
      const track = grid.first + trackOf(grid, i, axis);
      const low = pointOf(track, axis, 0);
      const high = pointOf(track, axis, 1);
      const canStretch = child.element.size[axis].preferred === "content";
      problem.add(minus(pointOf(child.index, axis, 0), low), "equal", 0, REQUIRED);
      problem.add(
        minus(pointOf(child.index, axis, 1), high),
        canStretch ? "equal" : "atMost",
        0,
        CONTAIN,
      );
    }
  }
}

function compileNode(problem: Problem, node: LayoutNode) {
  const { element, children } = node;
  const { layout } = element;
  compileSize(problem, node);
  if (!node.parent) {
    const strength = positionStrength(element);
    if (strength) {
      for (const axis of AXES) {
        const start = pointOf(node.index, axis, 0);
        problem.add(start, "equal", element.position[axis], strength);
      }
    }
  }
  if (children.length === 0) return;
  switch (layout.kind) {
    case "free":
      compileFree(problem, node);
      break;
    case "row":
    case "column": {
      const materials = children.map((child) => child.element.material);
      node.share = addShare(problem, [
        materials.reduce((sum, material) => sum + material.expansion, 0),
        materials.reduce((sum, material) => sum + material.compliance, 0),
      ]);
      compileFlex(problem, node, layout, layout.kind === "row" ? 0 : 1);
      break;
    }
    case "wrap":
      compileWrap(problem, node, layout.gap);
      break;
    case "grid":
      compileGrid(problem, node, layout);
      break;
  }
}

/** Expresses the trees below `elements` as rows. `constraints` must not mention any others. */
export function compile(
  elements: readonly LayoutElement[],
  constraints: readonly LayoutConstraint[],
): Compiled {
  const problem = new Problem();
  const nodes = new Map<string, LayoutNode>();
  const add = (element: LayoutElement, parent: LayoutNode | null): LayoutNode => {
    if (nodes.has(element.id)) {
      throw new Error(`Layout element "${element.id}" exists twice`);
    }
    const node: LayoutNode = {
      element,
      index: problem.addNode(),
      parent,
      children: [],
      share: null,
      flow: null,
      grid: null,
    };
    nodes.set(element.id, node);
    node.children = element.children.map((child) => add(child, node));
    return node;
  };
  const roots = elements.map((element) => add(element, null));
  for (const node of nodes.values()) {
    checkNode(node);
    // Containers add the share that their children refer to, so they have to come first.
    compileNode(problem, node);
  }
  for (const constraint of constraints) {
    addConstraint(problem, constraint, (id) => nodeOf(nodes, id).index);
  }
  return { problem, roots, nodes, constraints };
}

export function nodeOf(nodes: ReadonlyMap<string, LayoutNode>, id: string): LayoutNode {
  const node = nodes.get(id);
  if (!node) throw new Error(`Layout element "${id}" does not exist`);
  return node;
}
