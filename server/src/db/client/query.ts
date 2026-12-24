import { type SQL, type SQLWrapper, sql } from "drizzle-orm";
import type { Database } from "./connection.ts";

export async function one<T>(query: PromiseLike<T[]>): Promise<T | undefined> {
  const rows = await query;
  return rows[0];
}

export async function many<T>(query: PromiseLike<T[]>): Promise<T[]>;
export async function many<T>(db: Database, statement: SQL): Promise<T[]>;
export async function many<T>(
  source: PromiseLike<T[]> | Database,
  statement?: SQL,
): Promise<T[]> {
  if (statement) return (source as Database).all<T>(statement);
  return source as PromiseLike<T[]>;
}

/** An `IN` that takes a list of any length as one parameter; D1 allows 100 in a statement. */
export function inList(column: SQLWrapper, values: string[]): SQL {
  return sql`${column} IN (SELECT value FROM json_each(${JSON.stringify(values)}))`;
}

export async function exec(db: Database, statement: SQL): Promise<void> {
  await db.run(statement);
}
