import type { InArgs, InStatement, ResultSet, TransactionMode } from "@libsql/client";

export type WireStatement = InStatement | [string, InArgs?];

export type DatabaseRequest = { id: number } & (
  | { op: "open"; url: string; authToken?: string }
  | { op: "execute"; stmt: InStatement }
  | { op: "batch"; stmts: WireStatement[]; mode?: TransactionMode }
  | { op: "migrate"; stmts: InStatement[] }
  | { op: "executeMultiple"; sql: string }
  | { op: "transaction"; mode?: TransactionMode }
  | { op: "txExecute"; stmt: InStatement }
  | { op: "txBatch"; stmts: InStatement[] }
  | { op: "txExecuteMultiple"; sql: string }
  | { op: "commit" | "rollback" | "txClose" | "close" }
);

export interface WireResultSet {
  columns: string[];
  columnTypes: string[];
  rows: unknown[][];
  rowsAffected: number;
  lastInsertRowid: bigint | undefined;
}

export interface WireError {
  name: string;
  message: string;
  code?: string;
  extendedCode?: string;
  rawCode?: number;
  statementIndex?: number;
}

export type DatabaseResponse = { id: number } & (
  | { ok: true; result: WireResultSet | WireResultSet[] | null }
  | { ok: false; error: WireError }
);

export type WireResult = (DatabaseResponse & { ok: true })["result"];

export function wireResultSet(result: ResultSet): WireResultSet {
  return {
    columns: result.columns,
    columnTypes: result.columnTypes,
    rows: result.rows.map((row) => Array.from(row as ArrayLike<unknown>)),
    rowsAffected: result.rowsAffected,
    lastInsertRowid: result.lastInsertRowid,
  };
}
