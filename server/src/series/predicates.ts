export type SeriesPredicate =
  | {
      column: string;
      op: "eq" | "ne" | "lt" | "lte" | "gt" | "gte";
      value: number | string;
    }
  | { column: string; op: "in"; value: Array<number | string> }
  | { column: string; op: "contains"; value: string }
  | { column: string; op: "exists" };

export type PruneReason = "range" | "missing" | "stats" | "values" | "bloom";
