import { AsyncLocalStorage } from "node:async_hooks";
import {
  type Client,
  type InArgs,
  type InStatement,
  LibsqlBatchError,
  LibsqlError,
  type Replicated,
  type ResultSet,
  type Row,
  type Transaction,
  type TransactionMode,
} from "@libsql/client";
import { appLogger } from "#observability/logger.ts";
import type {
  DatabaseRequest,
  DatabaseResponse,
  WireError,
  WireResult,
  WireResultSet,
  WireStatement,
} from "./databaseWorkerProtocol.ts";

type WithoutId<T> = T extends unknown ? Omit<T, "id"> : never;
type Request = WithoutId<DatabaseRequest>;
type Result = WireResult;

function workerUrl(): URL {
  return import.meta.url.includes("$bunfs")
    ? new URL("./src/platform/bun/databaseWorker.js", import.meta.url)
    : new URL("./databaseWorker.ts", import.meta.url);
}

function toError(error: WireError): Error {
  if (error.code !== undefined) {
    return error.statementIndex !== undefined
      ? new LibsqlBatchError(
          error.message,
          error.statementIndex,
          error.code,
          error.extendedCode,
          error.rawCode,
        )
      : new LibsqlError(error.message, error.code, error.extendedCode, error.rawCode);
  }
  const rebuilt = new Error(error.message);
  rebuilt.name = error.name;
  return rebuilt;
}

function rowPrototype(columns: string[]): object | null {
  if (
    new Set(columns).size !== columns.length ||
    columns.some((column) => column === "length" || /^\d+$/.test(column))
  ) {
    return null;
  }
  const prototype = {};
  Object.defineProperty(prototype, "length", { value: columns.length });
  columns.forEach((column, index) => {
    Object.defineProperty(prototype, index, {
      get(this: Record<string, unknown>) {
        return this[column];
      },
    });
  });
  return prototype;
}

function toPrototypedRow(values: unknown[], columns: string[], prototype: object): Row {
  const row: Record<string, unknown> = Object.create(prototype);
  for (let i = 0; i < values.length; i++) row[columns[i] as string] = values[i];
  return row as Row;
}

function toRow(values: unknown[], columns: string[]): Row {
  const row = {};
  Object.defineProperty(row, "length", { value: values.length });
  for (let i = 0; i < values.length; i++) {
    const value = values[i];
    Object.defineProperty(row, i, { value });
    const column = columns[i] as string;
    if (!Object.hasOwn(row, column)) {
      Object.defineProperty(row, column, {
        value,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
  }
  return row as Row;
}

function toResultSet(wire: WireResultSet): ResultSet {
  const prototype = wire.rows.length > 0 ? rowPrototype(wire.columns) : null;
  return {
    columns: wire.columns,
    columnTypes: wire.columnTypes,
    rows: wire.rows.map((values) =>
      prototype
        ? toPrototypedRow(values, wire.columns, prototype)
        : toRow(values, wire.columns),
    ),
    rowsAffected: wire.rowsAffected,
    lastInsertRowid: wire.lastInsertRowid,
    toJSON: () => ({
      columns: wire.columns,
      columnTypes: wire.columnTypes,
      rows: wire.rows,
      rowsAffected: wire.rowsAffected,
      lastInsertRowid: wire.lastInsertRowid?.toString() ?? null,
    }),
  };
}

function toStatement(stmtOrSql: InStatement, args?: InArgs): InStatement {
  return typeof stmtOrSql === "string" ? { sql: stmtOrSql, args: args ?? [] } : stmtOrSql;
}

function single(result: Result): ResultSet {
  if (result === null || Array.isArray(result)) {
    throw new Error("Expected one result set from the database worker");
  }
  return toResultSet(result);
}

function many(result: Result): ResultSet[] {
  if (!Array.isArray(result)) {
    throw new Error("Expected result sets from the database worker");
  }
  return result.map(toResultSet);
}

interface WorkerRef {
  ref?: () => void;
  unref?: () => void;
}

class WorkerConnection {
  readonly worker: Worker;
  readonly ref: (() => void) | undefined;
  readonly unref: (() => void) | undefined;
  readonly pending = new Map<
    number,
    { resolve: (result: Result) => void; reject: (error: Error) => void }
  >();
  nextId = 1;
  failure: Error | null = null;
  lastRequestAt = Date.now();
  idleRelease: ReturnType<typeof setTimeout> | null = null;

  constructor(url: string, authToken: string | undefined) {
    this.worker = new Worker(workerUrl(), { type: "module" });
    const { ref, unref } = this.worker as Worker & WorkerRef;
    this.ref = ref?.bind(this.worker);
    this.unref = unref?.bind(this.worker);
    this.unref?.();
    this.worker.addEventListener("message", (event: MessageEvent<DatabaseResponse>) => {
      const response = event.data;
      const waiter = this.pending.get(response.id);
      if (!waiter) throw new Error(`Unexpected database worker response ${response.id}`);
      this.pending.delete(response.id);
      if (this.pending.size === 0) this.releaseWhenIdle();
      if (response.ok) waiter.resolve(response.result);
      else waiter.reject(toError(response.error));
    });
    this.worker.addEventListener("error", (event) => {
      this.fail(new Error(`Database worker crashed: ${event.message}`));
    });
    this.request({ op: "open", url, authToken }).catch(() => {});
  }

  request(request: Request): Promise<Result> {
    if (this.failure) return Promise.reject(this.failure);
    this.lastRequestAt = Date.now();
    const id = this.nextId++;
    return new Promise<Result>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      if (this.idleRelease) {
        clearTimeout(this.idleRelease);
        this.idleRelease = null;
      } else if (this.pending.size === 1) {
        this.ref?.();
      }
      this.worker.postMessage({ id, ...request });
    });
  }

  releaseWhenIdle(): void {
    this.idleRelease ??= setTimeout(() => {
      this.idleRelease = null;
      if (this.pending.size === 0) this.unref?.();
    }, 1_000);
    this.idleRelease.unref?.();
  }

  fail(error: Error): void {
    this.failure ??= error;
    for (const waiter of this.pending.values()) waiter.reject(error);
    this.pending.clear();
    this.worker.terminate();
  }

  close(): void {
    const closing = this.request({ op: "close" });
    this.failure ??= new Error("The database connection is closed");
    closing.then(
      () => this.worker.terminate(),
      (error: unknown) => {
        appLogger.error("Closing a database worker failed", { error });
        this.worker.terminate();
      },
    );
  }
}

class WorkerTransaction implements Transaction {
  closed = false;
  readonly ended: Promise<void>;
  readonly settle: () => void;

  constructor(
    readonly connection: WorkerConnection,
    readonly release: () => void,
  ) {
    const { promise, resolve } = Promise.withResolvers<void>();
    this.ended = promise;
    this.settle = resolve;
  }

  async execute(stmt: InStatement): Promise<ResultSet> {
    return single(await this.connection.request({ op: "txExecute", stmt }));
  }

  async batch(stmts: InStatement[]): Promise<ResultSet[]> {
    return many(await this.connection.request({ op: "txBatch", stmts }));
  }

  async executeMultiple(sql: string): Promise<void> {
    await this.connection.request({ op: "txExecuteMultiple", sql });
  }

  async commit(): Promise<void> {
    await this.connection.request({ op: "commit" });
    this.end();
  }

  async rollback(): Promise<void> {
    if (this.closed) return;
    try {
      await this.connection.request({ op: "rollback" });
    } finally {
      this.end();
    }
  }

  close(): void {
    if (this.closed) return;
    this.connection.request({ op: "txClose" }).then(
      () => this.end(),
      (error: unknown) => {
        appLogger.error("Closing a database transaction failed", { error });
        this.end();
      },
    );
  }

  end(): void {
    if (this.closed) return;
    this.closed = true;
    this.release();
    this.settle();
  }
}

const transactionBodies = new AsyncLocalStorage<WorkerTransaction>();

const MAX_READERS = 3;
const READER_IDLE_MS = 60_000;
const READER_SWEEP_MS = 30_000;

function isRead(stmt: InStatement): boolean {
  return /^\s*select\b/i.test(typeof stmt === "string" ? stmt : stmt.sql);
}

export class WorkerClient implements Client {
  readonly protocol = "file";
  closed = false;
  readonly writer: WorkerConnection;
  readonly readers: WorkerConnection[] = [];
  active: WorkerTransaction | null = null;
  readonly readerSweep: ReturnType<typeof setInterval>;

  constructor(
    readonly url: string,
    readonly authToken: string | undefined,
    readonly memory: boolean,
  ) {
    this.writer = new WorkerConnection(url, authToken);
    this.readerSweep = setInterval(() => this.trimIdleReaders(), READER_SWEEP_MS);
    this.readerSweep.unref?.();
  }

  idle(): boolean {
    return (
      !this.active &&
      this.writer.pending.size === 0 &&
      this.readers.every((reader) => reader.pending.size === 0)
    );
  }

  trimIdleReaders(now = Date.now()): void {
    for (let index = this.readers.length - 1; index >= 0; index -= 1) {
      const reader = this.readers[index];
      if (reader.failure || reader.pending.size > 0) continue;
      if (now - reader.lastRequestAt < READER_IDLE_MS) continue;
      this.readers.splice(index, 1);
      reader.close();
    }
  }

  async whenWriterFree<T>(take: () => Promise<T>): Promise<T> {
    if (this.closed) throw new LibsqlError("The client is closed", "CLIENT_CLOSED");
    while (this.active) {
      if (transactionBodies.getStore() === this.active) {
        throw new Error(
          "A statement outside the open transaction cannot run inside its body: it would wait for that transaction to end",
        );
      }
      await this.active.ended;
    }
    return take();
  }

  reader(): WorkerConnection {
    if (this.closed) throw new LibsqlError("The client is closed", "CLIENT_CLOSED");
    for (let index = this.readers.length - 1; index >= 0; index -= 1) {
      if (this.readers[index].failure) this.readers.splice(index, 1);
    }
    const idle = this.readers.find(
      (connection) => !connection.failure && connection.pending.size === 0,
    );
    if (idle) return idle;
    if (this.readers.length < MAX_READERS) {
      const spawned = new WorkerConnection(this.url, this.authToken);
      this.readers.push(spawned);
      return spawned;
    }
    return this.readers.reduce((least, connection) =>
      connection.pending.size < least.pending.size ? connection : least,
    );
  }

  onWriter(request: Request): Promise<Result> {
    return this.whenWriterFree(() => this.writer.request(request));
  }

  execute(stmt: InStatement): Promise<ResultSet>;
  execute(sql: string, args?: InArgs): Promise<ResultSet>;
  async execute(stmtOrSql: InStatement, args?: InArgs): Promise<ResultSet> {
    const stmt = toStatement(stmtOrSql, args);
    if (isRead(stmt) && !this.memory) {
      return single(await this.reader().request({ op: "execute", stmt }));
    }
    return single(await this.onWriter({ op: "execute", stmt }));
  }

  async batch(stmts: WireStatement[], mode?: TransactionMode): Promise<ResultSet[]> {
    return many(await this.onWriter({ op: "batch", stmts, mode }));
  }

  async migrate(stmts: InStatement[]): Promise<ResultSet[]> {
    return many(await this.onWriter({ op: "migrate", stmts }));
  }

  async executeMultiple(sql: string): Promise<void> {
    await this.onWriter({ op: "executeMultiple", sql });
  }

  transaction(mode?: TransactionMode): Promise<Transaction> {
    return this.whenWriterFree(async () => {
      const transaction = new WorkerTransaction(this.writer, () => {
        this.active = null;
      });
      this.active = transaction;
      try {
        await this.writer.request({ op: "transaction", mode });
      } catch (error) {
        transaction.end();
        throw error;
      }
      return transaction;
    });
  }

  runInTransactionBody<T>(fn: () => Promise<T>): Promise<T> {
    if (!this.active) throw new Error("No transaction is open on this client");
    return transactionBodies.run(this.active, fn);
  }

  sync(): Promise<Replicated> {
    throw new Error("A local database has no replica to sync");
  }

  reconnect(): void {
    throw new Error("A local database worker cannot reconnect");
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.readerSweep);
    this.writer.close();
    for (const reader of this.readers) reader.close();
  }
}
