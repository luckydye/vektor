import { type Compiled, compile, type LayoutNode } from "./compile.ts";
import { constrainedIds, type LayoutConstraint } from "./constraint.ts";
import type { LayoutElement } from "./element.ts";
import { estimate } from "./estimate.ts";
import { findIslands, type Island, type Schedules } from "./island.ts";
import type { Flow, Problem } from "./problem.ts";
import { solve } from "./solve.ts";

/** Force per pixel that pulls what is shown towards the layout. */
const PULL = 1;
/** Distance in pixels below which a motion has ended. */
const ARRIVED = 0.01;

/** Left, top, right and bottom on the canvas. */
export type LayoutRect = readonly [number, number, number, number];

/** Trees that constraints join. Nothing outside has an influence on them. */
interface Part {
  roots: readonly LayoutElement[];
  constraints: readonly LayoutConstraint[];
  compiled: Compiled;
  islands: Island[];
  /** The layout, four edges per node. */
  x: Float64Array;
  memory: Float64Array;
  /** What is on the screen. It moves towards `x`. */
  shown: Float64Array;
  /** Pixels per second of each edge of `shown`, relative to its frame. */
  velocity: Float64Array;
  isMoving: boolean;
  /** Whether the layout depends on the edits that led to it. */
  isWarm: boolean;
  isSettled: boolean;
}

export interface LayoutEdit {
  roots: readonly LayoutElement[];
  constraints: readonly LayoutConstraint[];
  /** Starts from the last layout, which is faster, instead of one that only the input decides. */
  isWarm: boolean;
  /** Where an element is on the screen before the edit. */
  placeOf: (id: string) => LayoutRect;
}

function rectAt(x: Float64Array, node: number): LayoutRect {
  return [x[node * 4], x[node * 4 + 1], x[node * 4 + 2], x[node * 4 + 3]];
}

function sameItems<T>(a: readonly T[], b: readonly T[]): boolean {
  return a.length === b.length && a.every((item, i) => item === b[i]);
}

/** Returns whether every island came to rest. */
function solveAll(
  problem: Problem,
  islands: readonly Island[],
  x: Float64Array,
  memory: Float64Array,
): boolean {
  let isSettled = true;
  for (const island of islands) {
    if (!solve(problem, island, x, memory)) isSettled = false;
  }
  return isSettled;
}

/** Whether islands and forces of one problem also fit the other. */
function sameStructure(a: Compiled, b: Compiled): boolean {
  const nodesOf = ({ flows }: Problem) =>
    flows.flatMap((flow) => [flow.node, ...("items" in flow ? flow.items : [])]);
  return (
    a.problem.nodeCount === b.problem.nodeCount &&
    a.problem.rows.length === b.problem.rows.length &&
    sameItems([...a.nodes.keys()], [...b.nodes.keys()]) &&
    sameItems(nodesOf(a.problem), nodesOf(b.problem)) &&
    a.problem.rows.every((row, i) => {
      const other = b.problem.rows[i];
      return (
        row.alternatives === other.alternatives &&
        sameItems(row.variables, other.variables)
      );
    })
  );
}

function sameFlow(a: Flow, b: Flow): boolean {
  if (!a.padding.every((side, i) => side === b.padding[i])) return false;
  return "content" in a
    ? "content" in b && a.content === b.content
    : "gap" in b && a.gap === b.gap;
}

/** Whether an island asks for the same as before in a problem of the same structure. */
function isSameIsland(island: Island, a: Problem, b: Problem): boolean {
  return (
    island.flows.every((flow) => sameFlow(a.flows[flow], b.flows[flow])) &&
    island.rows.every((index) => {
      const [row, other] = [a.rows[index], b.rows[index]];
      return (
        row.target === other.target &&
        row.compliance === other.compliance &&
        row.forceMin === other.forceMin &&
        row.forceMax === other.forceMax &&
        sameItems(row.coefficients, other.coefficients)
      );
    })
  );
}

/** How far a tree was moved as a whole, or null if something else changed too. */
function translation(before: LayoutElement, after: LayoutElement) {
  const keys = Object.keys(before) as (keyof LayoutElement)[];
  if (keys.some((key) => key !== "position" && before[key] !== after[key])) return null;
  return [
    after.position[0] - before.position[0],
    after.position[1] - before.position[1],
  ] as const;
}

/** Keeps trees of elements arranged while they are edited, and moves them there smoothly. */
export class CanvasLayout {
  /** By their first root. */
  parts = new Map<string, Part>();
  /** The part of every element. */
  owners = new Map<string, Part>();
  schedules: Schedules = new Map();
  /** Parts that were arranged since they were last asked for. */
  arranged = new Set<Part>();

  /** Arranges what changed. Elements that are still the same object count as unchanged. */
  update({ roots, constraints, isWarm, placeOf }: LayoutEdit) {
    const before = this.parts;
    this.parts = new Map();
    const changed: Part[] = [];
    for (const group of joinRoots(roots, constraints)) {
      const old = before.get(group.roots[0].id);
      const isSame =
        old !== undefined &&
        sameItems(old.roots, group.roots) &&
        sameItems(old.constraints, group.constraints);
      const part =
        isSame && (isWarm || !old.isWarm)
          ? old
          : this.arrange(group, old, isWarm, placeOf);
      this.parts.set(group.roots[0].id, part);
      if (part !== old) changed.push(part);
      if (!isSame || part !== old) this.arranged.add(part);
    }
    const gone = [...before].filter(([key, part]) => this.parts.get(key) !== part);
    for (const [, part] of gone) {
      this.arranged.delete(part);
      for (const id of part.compiled.nodes.keys()) this.owners.delete(id);
    }
    for (const part of changed) {
      for (const id of part.compiled.nodes.keys()) this.owners.set(id, part);
    }
    if (gone.some(([, part]) => !changed.some(({ islands }) => islands === part.islands))) {
      this.pruneSchedules();
    }
  }

  pruneSchedules() {
    const used = new Set<unknown>();
    for (const part of this.parts.values()) {
      for (const island of part.islands) used.add(island.schedule);
    }
    for (const [structure, schedule] of this.schedules) {
      if (!used.has(schedule)) this.schedules.delete(structure);
    }
  }

  arrange(
    { roots, constraints }: Pick<Part, "roots" | "constraints">,
    old: Part | undefined,
    isWarm: boolean,
    placeOf: LayoutEdit["placeOf"],
  ): Part {
    if (old && roots.length === 1 && old.roots.length === 1 && constraints.length === 0) {
      const offset = old.constraints.length === 0 && translation(old.roots[0], roots[0]);
      if (offset && (isWarm || !old.isWarm)) {
        old.compiled.roots[0].element = roots[0];
        old.roots = roots;
        for (let edge = 0; edge < old.x.length; edge++) old.x[edge] += offset[edge % 2];
        old.isMoving = true;
        return old;
      }
    }
    const compiled = compile(roots, constraints);
    const { problem } = compiled;
    const fits = old !== undefined && sameStructure(old.compiled, compiled);
    const starts = isWarm && fits;
    const islands = fits ? old.islands : findIslands(problem, this.schedules);
    const x = starts ? old.x : estimate(compiled);
    const memory = starts ? old.memory : new Float64Array(problem.rows.length);
    const changed =
      starts && old.isSettled
        ? islands.filter((island) => !isSameIsland(island, old.compiled.problem, problem))
        : islands;
    const isSettled = solveAll(problem, changed, x, memory);

    const shown = fits ? old.shown : Float64Array.from(x);
    if (!fits) {
      for (const [id, { index }] of compiled.nodes) shown.set(placeOf(id), index * 4);
    }
    return {
      roots,
      constraints,
      compiled,
      islands,
      x,
      memory,
      shown,
      velocity: fits ? old.velocity : new Float64Array(x.length),
      isMoving: shown.some((edge, i) => Math.abs(edge - x[i]) >= ARRIVED),
      isWarm: starts || (isWarm && old !== undefined),
      isSettled,
    };
  }

  isMoving(): boolean {
    return [...this.parts.values()].some((part) => part.isMoving);
  }

  /** The elements of all parts that were arranged since the last call. */
  takeArranged(): string[] {
    const ids = [...this.arranged].flatMap((part) => [...part.compiled.nodes.keys()]);
    this.arranged.clear();
    return ids;
  }

  /**
   * Moves what is shown towards the layout for `dt` seconds, where 0 only lets everything keep
   * its place in what moves around it. Those in `held` are in the hand of
   * the user and do not lag behind. Returns whether anything is still on its way.
   */
  advance(dt: number, held: ReadonlySet<string>): boolean {
    let isMoving = false;
    for (const part of this.parts.values()) {
      if (!part.isMoving) continue;
      part.isMoving = false;
      const { x, shown, velocity } = part;
      const before = shown.slice();
      // Parents come first. Content travels along with whatever contains it.
      for (const [id, node] of part.compiled.nodes) {
        if (advanceNode(node, part, before, dt, held.has(id))) part.isMoving = true;
      }
      if (part.isMoving) isMoving = true;
      else {
        shown.set(x);
        velocity.fill(0);
      }
    }
    return isMoving;
  }

  /** Shows the layout without moving there. */
  arrive() {
    for (const part of this.parts.values()) {
      part.shown.set(part.x);
      part.velocity.fill(0);
      part.isMoving = false;
    }
  }

  has(id: string): boolean {
    return this.owners.has(id);
  }

  nodeOf(id: string): { part: Part; node: LayoutNode } {
    const part = this.owners.get(id);
    const node = part?.compiled.nodes.get(id);
    if (!part || !node) throw new Error(`Layout element "${id}" does not exist`);
    return { part, node };
  }

  /** Where an element comes to rest. */
  rectOf(id: string): LayoutRect {
    const { part, node } = this.nodeOf(id);
    return rectAt(part.x, node.index);
  }

  /** Where an element is on the screen. */
  shownRectOf(id: string): LayoutRect {
    const { part, node } = this.nodeOf(id);
    return rectAt(part.shown, node.index);
  }

  /** Lets an element start its way to its place from `rect`. */
  showAt(id: string, rect: LayoutRect) {
    const { part, node } = this.nodeOf(id);
    part.shown.set(rect, node.index * 4);
    part.velocity.fill(0, node.index * 4, node.index * 4 + 4);
    part.isMoving = true;
  }

  /** The layout of the part around `id` if one of its trees were different. */
  preview(id: string, change: (root: LayoutElement) => LayoutElement) {
    const { part } = this.nodeOf(id);
    const compiled = compile(part.roots.map(change), part.constraints);
    const { problem } = compiled;
    const fits = part.isSettled && sameStructure(part.compiled, compiled);
    const x = fits ? part.x.slice() : estimate(compiled);
    const memory = fits ? part.memory.slice() : new Float64Array(problem.rows.length);
    const islands = fits
      ? part.islands.filter((island) => !isSameIsland(island, part.compiled.problem, problem))
      : findIslands(problem, this.schedules);
    const isSettled = solveAll(problem, islands, x, memory);
    const node = compiled.nodes.get(id);
    if (!node) throw new Error(`Layout element "${id}" does not exist`);
    return isSettled ? rectAt(x, node.index) : null;
  }
}

/** Returns whether the node is still on its way. */
function advanceNode(
  node: LayoutNode,
  { x, shown, velocity }: Part,
  before: Float64Array,
  dt: number,
  isHeld: boolean,
): boolean {
  const base = node.index * 4;
  if (isHeld) {
    for (let v = base; v < base + 4; v++) {
      shown[v] = x[v];
      velocity[v] = 0;
    }
    return false;
  }
  const { mass, damping } = node.element.material;
  const inertia = mass / (dt * dt);
  const decay = Math.exp(-damping * dt);
  let isMoving = false;
  for (let edge = 0; edge < 4; edge++) {
    const v = base + edge;
    // Left and top move relative to the parent, right and bottom relative to those.
    const parent = node.parent ? node.parent.index * 4 + edge : -1;
    const frame = edge < 2 ? parent : v - 2;
    const from = before[v] - (frame < 0 ? 0 : before[frame]);
    const to = x[v] - (frame < 0 ? 0 : x[frame]);
    const goal = from + velocity[v] * dt * decay;
    const now = dt === 0 ? from : (inertia * goal + PULL * to) / (inertia + PULL);
    if (dt > 0) velocity[v] = (now - from) / dt;
    shown[v] = now + (frame < 0 ? 0 : shown[frame]);
    if (Math.abs(now - to) >= ARRIVED || Math.abs(now - from) >= ARRIVED) isMoving = true;
  }
  return isMoving;
}

/** Groups roots that constraints connect, each group in the order of `roots`. */
function joinRoots(
  roots: readonly LayoutElement[],
  constraints: readonly LayoutConstraint[],
): { roots: LayoutElement[]; constraints: LayoutConstraint[] }[] {
  if (constraints.length === 0) {
    return roots.map((root) => ({ roots: [root], constraints: [] }));
  }
  const rootOf = new Map<string, number>();
  const visit = (element: LayoutElement, root: number) => {
    rootOf.set(element.id, root);
    for (const child of element.children) visit(child, root);
  };
  for (const [index, root] of roots.entries()) visit(root, index);
  const groupOf = roots.map((_, index) => index);
  const find = (index: number): number =>
    groupOf[index] === index ? index : find(groupOf[index]);
  const groupFor = (id: string) => {
    const root = rootOf.get(id);
    if (root === undefined) throw new Error(`Layout element "${id}" does not exist`);
    return find(root);
  };
  for (const { rule } of constraints) {
    const [first, ...others] = constrainedIds(rule).map(groupFor);
    for (const other of others) {
      const [a, b] = [find(first), find(other)];
      groupOf[Math.max(a, b)] = Math.min(a, b);
    }
  }
  const groups = new Map<
    number,
    { roots: LayoutElement[]; constraints: LayoutConstraint[] }
  >();
  for (const [index, root] of roots.entries()) {
    const group = groups.get(find(index));
    if (group) group.roots.push(root);
    else groups.set(find(index), { roots: [root], constraints: [] });
  }
  for (const constraint of constraints) {
    groups
      .get(groupFor(constrainedIds(constraint.rule)[0]))
      ?.constraints.push(constraint);
  }
  return [...groups.values()];
}
