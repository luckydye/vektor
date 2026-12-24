import type { DurableObjectStorage, SqlStorageValue } from "@cloudflare/workers-types";

/** A Durable Object's database, as the core's `JsSql` expects it. */
export class ObjectSql {
  settle: ((commit: boolean) => void) | null = null;
  running: Promise<void> = Promise.resolve();

  constructor(readonly storage: DurableObjectStorage) {}

  rows(sql: string, params: SqlStorageValue[]): Iterator<SqlStorageValue[]> {
    return this.storage.sql.exec(sql, ...params).raw();
  }

  /** Holds a storage transaction open until `finish`, since SQL cannot begin one here. */
  begin(): Promise<void> {
    if (this.settle) throw new Error("A transaction is already open");
    return new Promise((begun, failed) => {
      this.running = this.storage.transaction(
        (transaction) =>
          new Promise<void>((end) => {
            this.settle = (commit) => {
              if (!commit) transaction.rollback();
              end();
            };
            begun();
          }),
      );
      this.running.catch(failed);
    });
  }

  async finish(commit: boolean): Promise<void> {
    if (!this.settle) throw new Error("No transaction is open");
    const settle = this.settle;
    this.settle = null;
    settle(commit);
    await this.running;
  }
}
