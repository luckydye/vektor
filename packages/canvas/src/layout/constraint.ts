import { AXES, type Axis } from "./element.ts";
import {
  lengthOf,
  minus,
  type Problem,
  pointOf,
  type Relation,
  type Strength,
} from "./problem.ts";

/** A point along one axis of an element: 0 is the left or top edge, 1 the right or bottom. */
export interface LayoutAnchor {
  id: string;
  axis: Axis;
  at: number;
}

export interface LayoutSide {
  id: string;
  axis: Axis;
}

export type LayoutRule =
  /** `a` relates to `b + offset`. */
  | {
      kind: "place";
      a: LayoutAnchor;
      b: LayoutAnchor;
      offset: number;
      relation: Relation;
    }
  /** `a` relates to a coordinate of the canvas. */
  | { kind: "pin"; a: LayoutAnchor; value: number; relation: Relation }
  | { kind: "extent"; a: LayoutSide; value: number; relation: Relation }
  /** The extent of `a` relates to `ratio * extent of b + offset`. */
  | {
      kind: "proportion";
      a: LayoutSide;
      b: LayoutSide;
      ratio: number;
      offset: number;
      relation: Relation;
    }
  /** The gap between the first two equals the gap between the last two. */
  | { kind: "equalGap"; ids: readonly [string, string, string]; axis: Axis }
  /** The span from `first` to `last` is centred in `container`. */
  | {
      kind: "center";
      first: string;
      last: string;
      container: string;
      axis: Axis;
      offset: number;
    }
  /** The two do not overlap, along whichever axis needs the least movement. */
  | { kind: "separate"; ids: readonly [string, string]; gap: number };

/** Can connect elements with different parents. Treated as immutable, like elements. */
export interface LayoutConstraint {
  rule: LayoutRule;
  strength: Strength;
}

export function constrainedIds(rule: LayoutRule): readonly string[] {
  switch (rule.kind) {
    case "place":
    case "proportion":
      return [rule.a.id, rule.b.id];
    case "pin":
    case "extent":
      return [rule.a.id];
    case "equalGap":
    case "separate":
      return rule.ids;
    case "center":
      return [rule.first, rule.last, rule.container];
  }
}

export function addEqualGap(
  problem: Problem,
  [a, b, c]: readonly [number, number, number],
  axis: Axis,
  strength: Strength,
) {
  const before = minus(pointOf(b, axis, 0), pointOf(a, axis, 1));
  const after = minus(pointOf(c, axis, 0), pointOf(b, axis, 1));
  problem.add(minus(before, after), "equal", 0, strength);
}

export function addCenter(
  problem: Problem,
  { first, last, container }: { first: number; last: number; container: number },
  axis: Axis,
  offset: number,
  strength: Strength,
) {
  const span = [
    [first * 4 + axis, 0.5],
    [last * 4 + axis + 2, 0.5],
  ] as const;
  problem.add(minus(span, pointOf(container, axis, 0.5)), "equal", offset, strength);
}

export function addConstraint(
  problem: Problem,
  { rule, strength }: LayoutConstraint,
  nodeOf: (id: string) => number,
) {
  const point = ({ id, axis, at }: LayoutAnchor) => pointOf(nodeOf(id), axis, at);
  const length = ({ id, axis }: LayoutSide) => lengthOf(nodeOf(id), axis);
  switch (rule.kind) {
    case "place":
      problem.add(
        minus(point(rule.a), point(rule.b)),
        rule.relation,
        rule.offset,
        strength,
      );
      break;
    case "pin":
      problem.add(point(rule.a), rule.relation, rule.value, strength);
      break;
    case "extent":
      problem.add(length(rule.a), rule.relation, rule.value, strength);
      break;
    case "proportion":
      problem.add(
        minus(length(rule.a), length(rule.b), rule.ratio),
        rule.relation,
        rule.offset,
        strength,
      );
      break;
    case "equalGap": {
      const [a, b, c] = rule.ids;
      addEqualGap(problem, [nodeOf(a), nodeOf(b), nodeOf(c)], rule.axis, strength);
      break;
    }
    case "center":
      addCenter(
        problem,
        {
          first: nodeOf(rule.first),
          last: nodeOf(rule.last),
          container: nodeOf(rule.container),
        },
        rule.axis,
        rule.offset,
        strength,
      );
      break;
    case "separate": {
      const [a, b] = rule.ids.map(nodeOf);
      const first = problem.rows.length;
      for (const axis of AXES) {
        for (const [near, far] of [
          [a, b],
          [b, a],
        ]) {
          const gap = minus(pointOf(far, axis, 0), pointOf(near, axis, 1));
          problem.add(gap, "atLeast", rule.gap, strength, first);
        }
      }
      break;
    }
  }
}
