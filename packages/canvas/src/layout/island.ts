import { flowRows, type Problem, type Row } from "./problem.ts";

/**
 * How to factorise `rows^T * stiffness * rows`. Depends on structure only, never on values.
 * Column `i` belongs to `order[i]`: first the diagonal, then the variables eliminated later.
 */
export interface Schedule {
  order: Int32Array;
  /** Where each column starts, and where the last one ends. */
  columns: Int32Array;
  /** The variable of each entry. */
  variables: Int32Array;
  /** The entry that each pair of terms of each row adds to, in order. */
  assembly: Int32Array;
  /** The entry that each pair of entries of each column subtracts from, in order. */
  updates: Int32Array;
}

/** By structure. Equal islands, such as those of cards on a board, share one. */
export type Schedules = Map<string, Schedule>;

/**
 * Rows and variables that share nothing with the rest, so they settle independently. Depends on
 * structure only, like its schedule.
 */
export interface Island {
  rows: number[];
  variables: number[];
  /** The variables of all rows after another, as positions in `variables`. */
  terms: Int32Array;
  /** Where the terms of each row start, and where the last ones end. */
  starts: Int32Array;
  flows: number[];
  /** The position in `rows` of each row that a flow writes to. */
  placeOfRow: ReadonlyMap<number, number>;
  /** Positions in `rows` of the first of every four rows of which only one acts. */
  alternatives: number[];
  schedule: Schedule;
}

export function findRoot(parents: Int32Array, start: number): number {
  let node = start;
  while (parents[node] !== node) {
    parents[node] = parents[parents[node]];
    node = parents[node];
  }
  return node;
}

/** Eliminates independent variables with few neighbours in rounds, which keeps the factor sparse. */
function eliminate(terms: readonly number[][], count: number) {
  const neighbours = Array.from({ length: count }, () => new Set<number>());
  for (const row of terms) {
    for (const a of row) {
      for (const b of row) if (a !== b) neighbours[a].add(b);
    }
  }
  const order: { variable: number; later: number[] }[] = [];
  let remaining = Array.from({ length: count }, (_, variable) => variable);
  while (remaining.length > 0) {
    remaining.sort((a, b) => neighbours[a].size - neighbours[b].size || a - b);
    const limit = neighbours[remaining[0]].size + 2;
    const blocked = new Set<number>();
    const chosen = new Set<number>();
    for (const variable of remaining) {
      if (neighbours[variable].size > limit) break;
      if (blocked.has(variable)) continue;
      chosen.add(variable);
      for (const neighbour of neighbours[variable]) blocked.add(neighbour);
    }
    for (const variable of chosen) {
      const later = [...neighbours[variable]];
      for (const a of later) {
        neighbours[a].delete(variable);
        for (const b of later) if (a !== b) neighbours[a].add(b);
      }
      order.push({ variable, later });
    }
    remaining = remaining.filter((variable) => !chosen.has(variable));
  }
  return order;
}

function createSchedule(terms: readonly number[][], count: number): Schedule {
  const order = eliminate(terms, count);
  const rank = new Int32Array(count);
  for (const [position, { variable }] of order.entries()) rank[variable] = position;

  const columns = new Int32Array(count + 1);
  const variables: number[] = [];
  const entries = new Map<number, number>();
  for (const [position, { variable, later }] of order.entries()) {
    later.sort((a, b) => rank[a] - rank[b]);
    for (const other of [variable, ...later]) {
      entries.set(variable * count + other, variables.length);
      variables.push(other);
    }
    columns[position + 1] = variables.length;
  }
  const entryOf = (a: number, b: number) => {
    const key = rank[a] <= rank[b] ? a * count + b : b * count + a;
    const entry = entries.get(key);
    if (entry === undefined) throw new Error("Variables of a row must have an entry");
    return entry;
  };

  const assembly: number[] = [];
  for (const row of terms) {
    for (let a = 0; a < row.length; a++) {
      for (let b = 0; b <= a; b++) assembly.push(entryOf(row[a], row[b]));
    }
  }
  const updates: number[] = [];
  for (const { later } of order) {
    for (let a = 0; a < later.length; a++) {
      for (let b = 0; b <= a; b++) updates.push(entryOf(later[a], later[b]));
    }
  }
  return {
    order: Int32Array.from(order, ({ variable }) => variable),
    columns,
    variables: Int32Array.from(variables),
    assembly: Int32Array.from(assembly),
    updates: Int32Array.from(updates),
  };
}

export function findIslands(problem: Problem, schedules: Schedules): Island[] {
  const count = problem.nodeCount * 4;
  const parents = Int32Array.from({ length: count }, (_, variable) => variable);
  const join = (a: number, b: number) => {
    parents[findRoot(parents, a)] = findRoot(parents, b);
  };
  const firstOf = (row: Row) => row.variables[0];
  for (const row of problem.rows) {
    for (const variable of row.variables) join(firstOf(row), variable);
    if (row.alternatives >= 0) join(firstOf(row), firstOf(problem.rows[row.alternatives]));
  }
  for (const flow of problem.flows) {
    for (const node of "content" in flow ? [flow.node] : [flow.node, ...flow.items]) {
      for (let edge = 0; edge < 4; edge++) join(flow.node * 4, node * 4 + edge);
    }
  }

  type Members = Pick<Island, "rows" | "variables" | "flows" | "alternatives">;
  const found = new Map<number, Members>();
  const islandOf = (variable: number) => {
    const root = findRoot(parents, variable);
    let island = found.get(root);
    if (!island) {
      island = { rows: [], variables: [], flows: [], alternatives: [] };
      found.set(root, island);
    }
    return island;
  };
  const local = new Int32Array(count);
  for (let variable = 0; variable < count; variable++) {
    local[variable] = islandOf(variable).variables.push(variable) - 1;
  }
  for (const [index, row] of problem.rows.entries()) {
    const island = islandOf(firstOf(row));
    const place = island.rows.push(index) - 1;
    if (row.alternatives === index) island.alternatives.push(place);
  }
  for (const [index, flow] of problem.flows.entries()) {
    islandOf(flow.node * 4).flows.push(index);
  }

  const islands: Island[] = [];
  for (const island of found.values()) {
    // Guides are only used on the axes they span.
    if (island.rows.length === 0) continue;
    const terms = island.rows.map((row) =>
      problem.rows[row].variables.map((variable) => local[variable]),
    );
    const structure = `${island.variables.length}|${terms.join(";")}`;
    let schedule = schedules.get(structure);
    if (!schedule) {
      schedule = createSchedule(terms, island.variables.length);
      schedules.set(structure, schedule);
    }
    const starts = new Int32Array(terms.length + 1);
    for (const [i, row] of terms.entries()) starts[i + 1] = starts[i] + row.length;
    const written = island.flows.flatMap((index) => flowRows(problem.flows[index]));
    const isWritten = new Set(written);
    const placeOfRow = new Map(
      written.length === 0
        ? []
        : island.rows.flatMap((row, place) =>
            isWritten.has(row) ? [[row, place] as const] : [],
          ),
    );
    islands.push({
      ...island,
      terms: Int32Array.from(terms.flat()),
      starts,
      placeOfRow,
      schedule,
    });
  }
  return islands;
}
