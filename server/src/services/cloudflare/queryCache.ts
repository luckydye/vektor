import { getTableName, is, Table } from "drizzle-orm";
import { Cache, type MutationOption } from "drizzle-orm/cache/core";

const KEPT_MS = 30_000;
/** A row that is not there yet may be created by another isolate at any moment. */
const EMPTY_KEPT_MS = 5_000;
/** Longer than a write takes, so that a read running beside it cannot store what it replaced. */
const UNSETTLED_MS = 5_000;
const MAX_ENTRIES = 1_000;

interface Entry {
  rows: unknown[];
  tables: string[];
  until: number;
}

/** Keeps the answers of queries marked `$withCache()` in the isolate, so most requests need no D1. */
export class QueryCache extends Cache {
  entries = new Map<string, Entry>();
  unsettledUntil = new Map<string, number>();

  strategy(): "explicit" {
    return "explicit";
  }

  isSettled(tables: string[]): boolean {
    const now = Date.now();
    return tables.every((table) => (this.unsettledUntil.get(table) ?? 0) <= now);
  }

  async get(key: string): Promise<unknown[] | undefined> {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.until > Date.now()) return entry.rows;
    this.entries.delete(key);
    return undefined;
  }

  async put(key: string, rows: unknown[], tables: string[]): Promise<void> {
    if (!this.isSettled(tables)) return;
    if (this.entries.size >= MAX_ENTRIES) {
      const [oldest] = this.entries.keys();
      this.entries.delete(oldest);
    }
    const kept = rows.length > 0 ? KEPT_MS : EMPTY_KEPT_MS;
    this.entries.set(key, { rows, tables, until: Date.now() + kept });
  }

  async onMutate({ tables = [] }: MutationOption): Promise<void> {
    const written = [tables]
      .flat()
      .map((table) => (is(table, Table) ? getTableName(table) : table));
    for (const table of written) {
      this.unsettledUntil.set(table, Date.now() + UNSETTLED_MS);
    }
    for (const [key, entry] of this.entries) {
      if (entry.tables.some((table) => written.includes(table))) this.entries.delete(key);
    }
  }
}
