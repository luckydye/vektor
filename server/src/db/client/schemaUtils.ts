import { sql } from "drizzle-orm";
import type { SQLiteColumn, SQLiteTable } from "drizzle-orm/sqlite-core";
import { getTableConfig } from "drizzle-orm/sqlite-core";
import type { Database } from "./connection.ts";
import { exec } from "./query.ts";

interface ColumnInfo {
  name: string;
  columnType: string;
  primary?: boolean;
  autoIncrement?: boolean;
  notNull?: boolean;
  hasDefault?: boolean;
  default?: unknown;
  isUnique?: boolean;
}

function quoteIdentifier(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

export function generateCreateTableSQL(table: SQLiteTable): string {
  const config = getTableConfig(table);
  const columns = config.columns;

  const columnDefs: string[] = [];
  const foreignKeys: string[] = [];
  const constraints: string[] = [];

  if (config.primaryKeys && config.primaryKeys.length > 0) {
    const pkColumns = config.primaryKeys[0].columns.map((col) => col.name);
    constraints.push(`PRIMARY KEY (${pkColumns.join(", ")})`);
  }

  for (const column of columns) {
    const col = column as unknown as ColumnInfo;
    let def = `"${col.name}" ${getSQLiteType(col)}`;

    if (col.primary && (!config.primaryKeys || config.primaryKeys.length === 0)) {
      def += " PRIMARY KEY";
      if (col.autoIncrement) {
        def += " AUTOINCREMENT";
      }
    }

    def += columnConstraints(col);

    columnDefs.push(def);
  }

  for (const foreignKey of config.foreignKeys) {
    const reference = foreignKey.reference();
    const localColumns = reference.columns.map((column) => quoteIdentifier(column.name));
    const foreignColumns = reference.foreignColumns.map((column) =>
      quoteIdentifier(column.name),
    );
    const foreignTable = quoteIdentifier(getTableConfig(reference.foreignTable).name);

    let definition = `FOREIGN KEY (${localColumns.join(", ")}) REFERENCES ${foreignTable}(${foreignColumns.join(", ")})`;
    if (foreignKey.onDelete) {
      definition += ` ON DELETE ${foreignKey.onDelete.toUpperCase()}`;
    }
    if (foreignKey.onUpdate) {
      definition += ` ON UPDATE ${foreignKey.onUpdate.toUpperCase()}`;
    }
    foreignKeys.push(definition);
  }

  const allDefs = [...columnDefs, ...foreignKeys, ...constraints];
  return `CREATE TABLE IF NOT EXISTS ${config.name} (\n  ${allDefs.join(",\n  ")}\n)`;
}

function columnConstraints(col: ColumnInfo): string {
  let constraints = "";

  if (col.notNull) {
    constraints += " NOT NULL";
  }

  if (col.hasDefault) {
    if (col.default !== undefined) {
      if (typeof col.default === "string") {
        constraints += ` DEFAULT '${col.default}'`;
      } else if (typeof col.default === "number") {
        constraints += ` DEFAULT ${col.default}`;
      } else if (typeof col.default === "boolean") {
        constraints += ` DEFAULT ${col.default ? 1 : 0}`;
      }
    }
  }

  if (col.isUnique) {
    constraints += " UNIQUE";
  }

  return constraints;
}

export async function columnExists(
  db: Database,
  table: string,
  column: string,
): Promise<boolean> {
  try {
    await exec(db, sql.raw(`SELECT "${column}" FROM ${table} LIMIT 0`));
    return true;
  } catch {
    return false;
  }
}

export async function addColumnIfMissing(
  db: Database,
  column: SQLiteColumn,
): Promise<void> {
  const table = getTableConfig(column.table).name;
  const col = column as unknown as ColumnInfo;
  if (await columnExists(db, table, col.name)) return;

  await exec(
    db,
    sql.raw(
      `ALTER TABLE ${table} ADD COLUMN "${col.name}" ${getSQLiteType(col)}${columnConstraints(col)}`,
    ),
  );
}

export async function renameColumnIfNeeded(
  db: Database,
  column: SQLiteColumn,
  formerName: string,
): Promise<void> {
  const table = getTableConfig(column.table).name;
  const col = column as unknown as ColumnInfo;
  if (await columnExists(db, table, col.name)) return;
  if (!(await columnExists(db, table, formerName))) return;

  await exec(
    db,
    sql.raw(`ALTER TABLE ${table} RENAME COLUMN "${formerName}" TO "${col.name}"`),
  );
}

function getSQLiteType(column: ColumnInfo): string {
  const colType = column.columnType;

  if (colType.includes("Text")) {
    return "TEXT";
  }

  if (colType.includes("Integer")) {
    return "INTEGER";
  }

  if (colType.includes("Timestamp") || colType.includes("Boolean")) {
    return "INTEGER";
  }

  if (colType.includes("Real")) {
    return "REAL";
  }

  if (colType.includes("Blob")) {
    return "BLOB";
  }

  return "TEXT";
}
