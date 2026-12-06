export interface GraphCommit {
  oid: string;
  parents: string[];
}

export interface GraphEdge {
  from: number;
  to: number;
}

export interface GraphRow {
  lane: number;
  edges: GraphEdge[];
  width: number;
}

export function layoutGraph(commits: readonly GraphCommit[]): GraphRow[] {
  const lanes: (string | null)[] = [];
  const rows: GraphRow[] = [];

  const claim = (oid: string): number => {
    const existing = lanes.indexOf(oid);
    if (existing !== -1) return existing;
    const free = lanes.indexOf(null);
    if (free !== -1) {
      lanes[free] = oid;
      return free;
    }
    lanes.push(oid);
    return lanes.length - 1;
  };

  for (const commit of commits) {
    const lane = claim(commit.oid);
    const merging: number[] = [];
    lanes.forEach((waiting, index) => {
      if (index !== lane && waiting === commit.oid) merging.push(index);
    });

    const before = lanes.map((waiting) => waiting !== null);
    for (const index of merging) lanes[index] = null;

    const [first, ...rest] = commit.parents;
    lanes[lane] = first ?? null;
    const parentLanes: number[] = first === undefined ? [] : [lane];
    for (const parent of rest) parentLanes.push(claim(parent));

    const edges: GraphEdge[] = [];
    before.forEach((occupied, index) => {
      if (!occupied || index === lane || merging.includes(index)) return;
      if (lanes[index] !== null) edges.push({ from: index, to: index });
    });
    for (const index of merging) edges.push({ from: index, to: lane });
    for (const index of parentLanes) edges.push({ from: lane, to: index });

    while (lanes.length > 0 && lanes[lanes.length - 1] === null) lanes.pop();

    rows.push({
      lane,
      edges,
      width: Math.max(lanes.length, lane + 1, ...edges.map((edge) => edge.to + 1)),
    });
  }

  return rows;
}
