import type { Axis, LayoutContent, LayoutElement } from "./element.ts";

/** Keeps contradictory required rows solvable: the violation is shared instead of diverging. */
const REQUIRED_COMPLIANCE = 1e-8;

/** Lets content that defines the width of its own container stay on one line. */
const WRAP_SLACK = 0.01;

export type Relation = "equal" | "atLeast" | "atMost";

export interface Strength {
  /** Displacement per unit of force. */
  compliance: number;
  /** The force beyond which it gives way. */
  limit: number;
}

/** Holds unless it contradicts another required constraint. */
export const REQUIRED: Strength = {
  compliance: REQUIRED_COMPLIANCE,
  limit: Number.POSITIVE_INFINITY,
};

/** Rigid until the force is reached, then gives way. */
export function yielding(force: number): Strength {
  return { compliance: REQUIRED_COMPLIANCE, limit: force };
}

/** A spring. */
export function elastic(compliance: number): Strength {
  return { compliance, limit: Number.POSITIVE_INFINITY };
}

/** Factors of variables, which are numbered `node * 4 + [left, top, right, bottom]`. */
export type Terms = readonly (readonly [variable: number, coefficient: number])[];

/** A point of a node: 0 is its left or top edge, 0.5 the centre, 1 the right or bottom edge. */
export function pointOf(node: number, axis: Axis, at: number): Terms {
  const low = node * 4 + axis;
  return [
    [low, 1 - at],
    [low + 2, at],
  ];
}

export function lengthOf(node: number, axis: Axis): Terms {
  const low = node * 4 + axis;
  return [
    [low, -1],
    [low + 2, 1],
  ];
}

/** `a - ratio * b` */
export function minus(a: Terms, b: Terms, ratio = 1): Terms {
  return [
    ...a,
    ...b.map(([variable, factor]) => [variable, -ratio * factor] as const),
  ];
}

/**
 * Measures `error = sum(coefficient * variable) - target` and answers with the force
 * `clamp(-error / compliance, forceMin, forceMax)`. The layout is where all forces balance.
 */
export interface Row {
  variables: number[];
  coefficients: number[];
  target: number;
  compliance: number;
  forceMin: number;
  forceMax: number;
  /** First of four rows of which only the least violated one acts, or -1. */
  alternatives: number;
}

export interface ContentFlow {
  node: number;
  padding: LayoutElement["padding"];
  /** Receives the height including padding. */
  heightRow: number;
  content: LayoutContent;
}

export interface WrapFlow {
  node: number;
  padding: LayoutElement["padding"];
  heightRow: number;
  gap: number;
  items: number[];
  /** First of two rows (x, then y) per item that receive the positions. */
  positionRows: number;
}

/** Line breaking. It moves the targets of rows, not variables. */
export type Flow = ContentFlow | WrapFlow;

/** The rows whose targets line breaking decides. */
export function flowRows(flow: Flow): number[] {
  if ("content" in flow) return [flow.heightRow];
  const { heightRow, positionRows, items } = flow;
  return [heightRow, ...items.flatMap((_, i) => [positionRows + i * 2, positionRows + i * 2 + 1])];
}

export function contentHeight(flow: ContentFlow, width: number): number {
  const [left, top, right, bottom] = flow.padding;
  const available = Math.max(flow.content.minWidth, width - left - right) + WRAP_SLACK;
  return top + flow.content.heightAt(available) + bottom;
}

/** Positions of the items from the corner of the container, and the height it needs. */
export function wrapItems(
  flow: WrapFlow,
  width: number,
  sizeOf: (node: number) => readonly [number, number],
): { positions: [number, number][]; height: number } {
  const [start, above, end, below] = flow.padding;
  const available = width - start - end + WRAP_SLACK;
  let left = 0;
  let top = 0;
  let lineHeight = 0;
  const positions = flow.items.map((item): [number, number] => {
    const [itemWidth, itemHeight] = sizeOf(item);
    if (left > 0 && left + itemWidth > available) {
      top += lineHeight + flow.gap;
      left = 0;
      lineHeight = 0;
    }
    const position: [number, number] = [start + left, above + top];
    left += itemWidth + flow.gap;
    lineHeight = Math.max(lineHeight, itemHeight);
    return position;
  });
  return { positions, height: above + top + lineHeight + below };
}

/** A convex energy over the edges of nodes, written as linear rows. */
export class Problem {
  readonly rows: Row[] = [];
  readonly flows: Flow[] = [];
  nodeCount = 0;

  addNode(): number {
    return this.nodeCount++;
  }

  /** Demands that `terms` relate to `target`. Returns the index of the row. */
  add(
    terms: Terms,
    relation: Relation,
    target: number,
    { compliance, limit }: Strength,
    alternatives = -1,
  ): number {
    if (!(compliance > 0 && limit > 0 && Number.isFinite(target))) {
      throw new Error(
        `Invalid constraint: compliance ${compliance}, limit ${limit}, target ${target}`,
      );
    }
    const sign = relation === "atMost" ? -1 : 1;
    const variables: number[] = [];
    const coefficients: number[] = [];
    for (const [variable, coefficient] of terms) {
      if (coefficient === 0) continue;
      const slot = variables.indexOf(variable);
      if (slot >= 0) {
        coefficients[slot] += sign * coefficient;
      } else {
        variables.push(variable);
        coefficients.push(sign * coefficient);
      }
    }
    if (coefficients.every((coefficient) => coefficient === 0)) {
      throw new Error("A constraint compares a point with itself");
    }
    return (
      this.rows.push({
        variables,
        coefficients,
        target: sign * target,
        compliance,
        forceMin: relation === "equal" ? -limit : 0,
        forceMax: limit,
        alternatives,
      }) - 1
    );
  }
}
