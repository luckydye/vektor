import type { Island } from "./island.ts";
import { contentHeight, type Flow, type Problem, wrapItems } from "./problem.ts";

const MAX_STEPS = 200;
/** Largest movement in the last step that still counts as settled, in pixels. */
const TOLERANCE = 1e-6;
/** Movement below which a round ends: forces are remembered and lines are broken again. */
const ROUND_TOLERANCE = 1e-1;
/** Softens rigid rows within one round; the remembered force makes up for it across rounds. */
const SOFTENING = 1e-3;
/** Curvature of every variable, so that unconstrained ones stay where they are. */
const REGULARISATION = 1e-9;
/** Halvings of a step that went too far. */
const BISECTIONS = 50;

/** The rows of one island in flat arrays, numbered by their place in the island. */
interface Rows {
  coefficients: Float64Array;
  targets: Float64Array;
  compliance: Float64Array;
  forceMin: Float64Array;
  forceMax: Float64Array;
  memory: Float64Array;
  errors: Float64Array;
  forces: Float64Array;
  stiffness: Float64Array;
  slopes: Float64Array;
  /** Whether another alternative acts instead. */
  isIdle: Uint8Array;
}

function flatten({ rows }: Problem, island: Island, memory: Float64Array): Rows {
  const count = island.rows.length;
  const flat: Rows = {
    coefficients: new Float64Array(island.terms.length),
    targets: new Float64Array(count),
    compliance: new Float64Array(count),
    forceMin: new Float64Array(count),
    forceMax: new Float64Array(count),
    memory: new Float64Array(count),
    errors: new Float64Array(count),
    forces: new Float64Array(count),
    stiffness: new Float64Array(count),
    slopes: new Float64Array(count),
    isIdle: new Uint8Array(count),
  };
  let term = 0;
  for (let i = 0; i < count; i++) {
    const row = rows[island.rows[i]];
    for (let a = 0; a < row.coefficients.length; a++) {
      flat.coefficients[term++] = row.coefficients[a];
    }
    flat.targets[i] = row.target;
    flat.compliance[i] = row.compliance;
    flat.forceMin[i] = row.forceMin;
    flat.forceMax[i] = row.forceMax;
    flat.memory[i] = memory[island.rows[i]];
  }
  return flat;
}

/** Breaks lines at the current width of the container and moves the targets accordingly. */
function runFlow(
  flow: Flow,
  x: Float64Array,
  setTarget: (row: number, target: number) => void,
) {
  const widthOf = (node: number) => x[node * 4 + 2] - x[node * 4];
  const width = widthOf(flow.node);
  if ("content" in flow) {
    setTarget(flow.heightRow, contentHeight(flow, width));
    return;
  }
  const { positions, height } = wrapItems(flow, width, (node) => [
    widthOf(node),
    x[node * 4 + 3] - x[node * 4 + 1],
  ]);
  for (const [i, [left, top]] of positions.entries()) {
    setTarget(flow.positionRows + i * 2, left);
    setTarget(flow.positionRows + i * 2 + 1, top);
  }
  setTarget(flow.heightRow, height);
}

/**
 * Writes the change of each variable at which the linearised forces balance to `change`. The
 * factor goes to `values`.
 */
function newtonStep(
  { starts, terms, schedule }: Island,
  { coefficients, forces, stiffness }: Rows,
  values: Float64Array,
  change: Float64Array,
) {
  const { order, columns, variables, assembly, updates } = schedule;
  values.fill(0);
  change.fill(0);
  for (let i = 0; i < order.length; i++) values[columns[i]] = REGULARISATION;

  let next = 0;
  for (let i = 0; i < forces.length; i++) {
    const force = forces[i];
    const stiff = stiffness[i];
    const first = starts[i];
    const end = starts[i + 1];
    if (stiff === 0) next += ((end - first) * (end - first + 1)) / 2;
    if (force === 0 && stiff === 0) continue;
    for (let a = first; a < end; a++) {
      change[terms[a]] += force * coefficients[a];
      if (stiff === 0) continue;
      const scaled = stiff * coefficients[a];
      for (let b = first; b <= a; b++) values[assembly[next++]] += scaled * coefficients[b];
    }
  }

  next = 0;
  for (let i = 0; i < order.length; i++) {
    const first = columns[i] + 1;
    const end = columns[i + 1];
    const inverse = 1 / values[first - 1];
    const own = change[order[i]];
    for (let a = first; a < end; a++) {
      const factor = values[a] * inverse;
      if (factor === 0) {
        next += a - first + 1;
        continue;
      }
      change[variables[a]] -= factor * own;
      for (let b = first; b <= a; b++) values[updates[next++]] -= factor * values[b];
    }
  }
  for (let i = order.length - 1; i >= 0; i--) {
    const first = columns[i] + 1;
    const end = columns[i + 1];
    let value = change[order[i]];
    for (let a = first; a < end; a++) value -= values[a] * change[variables[a]];
    change[order[i]] = value / values[first - 1];
  }
}

function limit(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

/** Slope of the energy of all rows after a step of `length`. */
function energySlope(rows: Rows, length: number): number {
  const { errors, slopes, memory, compliance, forceMin, forceMax, isIdle } = rows;
  let total = 0;
  for (let i = 0; i < errors.length; i++) {
    if (isIdle[i] === 1 || slopes[i] === 0) continue;
    const error = errors[i] + length * slopes[i];
    const force = (memory[i] * SOFTENING - error) / (compliance[i] + SOFTENING);
    total -= limit(force, forceMin[i], forceMax[i]) * slopes[i];
  }
  return total;
}

/** Of alternatives only the least violated acts, so elements part where it takes the least. */
function chooseAlternatives(island: Island, { errors, isIdle }: Rows) {
  for (const first of island.alternatives) {
    let best = first;
    for (let i = first + 1; i < first + 4; i++) if (errors[i] > errors[best]) best = i;
    for (let i = first; i < first + 4; i++) isIdle[i] = i === best ? 0 : 1;
  }
}

/**
 * Moves `x` to where the forces of an island balance. `memory` holds the force of every row at
 * the end of the last round. Returns whether it came to rest.
 */
export function solve(
  problem: Problem,
  island: Island,
  x: Float64Array,
  memory: Float64Array,
): boolean {
  const { starts, terms, variables, flows, placeOfRow } = island;
  const rows = flatten(problem, island, memory);
  const { coefficients, targets, compliance, forceMin, forceMax } = rows;
  const { errors, forces, stiffness, slopes, isIdle } = rows;
  const count = errors.length;
  const values = new Float64Array(island.schedule.variables.length);
  const change = new Float64Array(variables.length);
  const at = Float64Array.from(variables, (variable) => x[variable]);
  const setTarget = (row: number, target: number) => {
    const place = placeOfRow.get(row);
    if (place === undefined) throw new Error("A flow writes to a row of another island");
    targets[place] = target;
  };
  let startsRound = true;
  let isAtRest = false;

  for (let step = 0; step < MAX_STEPS && !isAtRest; step++) {
    if (startsRound && flows.length > 0) {
      for (let v = 0; v < at.length; v++) x[variables[v]] = at[v];
      for (const flow of flows) runFlow(problem.flows[flow], x, setTarget);
    }
    for (let i = 0; i < count; i++) {
      let error = -targets[i];
      for (let a = starts[i]; a < starts[i + 1]; a++) error += coefficients[a] * at[terms[a]];
      errors[i] = error;
    }
    chooseAlternatives(island, rows);
    for (let i = 0; i < count; i++) {
      if (isIdle[i] === 1) {
        if (startsRound && step > 0) rows.memory[i] = 0;
        forces[i] = 0;
        stiffness[i] = 0;
        continue;
      }
      const softness = compliance[i] + SOFTENING;
      if (startsRound && step > 0) {
        const remembered = (rows.memory[i] * SOFTENING - errors[i]) / softness;
        rows.memory[i] = limit(remembered, forceMin[i], forceMax[i]);
      }
      const force = (rows.memory[i] * SOFTENING - errors[i]) / softness;
      stiffness[i] = force > forceMin[i] && force < forceMax[i] ? 1 / softness : 0;
      forces[i] = limit(force, forceMin[i], forceMax[i]);
    }

    newtonStep(island, rows, values, change);
    for (let i = 0; i < count; i++) {
      let slope = 0;
      for (let a = starts[i]; a < starts[i + 1]; a++) slope += coefficients[a] * change[terms[a]];
      slopes[i] = slope;
    }
    let inertia = 0;
    let movement = 0;
    for (let v = 0; v < change.length; v++) {
      inertia += REGULARISATION * change[v] * change[v];
      movement = Math.max(movement, Math.abs(change[v]));
    }
    if (!Number.isFinite(movement)) throw new Error("The layout diverged");

    // The energy is convex, so its slope along the step only rises: stop where it reaches zero.
    let length = 1;
    if (energySlope(rows, 1) + inertia > 0) {
      let low = 0;
      let high = 1;
      for (let i = 0; i < BISECTIONS && high - low > 1e-9; i++) {
        length = (low + high) / 2;
        if (energySlope(rows, length) + inertia * length > 0) high = length;
        else low = length;
      }
    }
    for (let v = 0; v < at.length; v++) at[v] += length * change[v];

    isAtRest = startsRound && step > 0 && movement <= TOLERANCE;
    // A row still pushing away from an error it has already overshot is not at rest.
    for (let i = 0; isAtRest && i < count; i++) {
      isAtRest = forces[i] * errors[i] <= 0 || Math.abs(errors[i]) <= TOLERANCE;
    }
    startsRound = movement <= ROUND_TOLERANCE;
  }
  for (let v = 0; v < at.length; v++) x[variables[v]] = at[v];
  for (let i = 0; i < count; i++) memory[island.rows[i]] = rows.memory[i];
  return isAtRest;
}
