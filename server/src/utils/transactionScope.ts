import { AsyncLocalStorage } from "node:async_hooks";

const transactions = new AsyncLocalStorage<{ open: boolean }>();

export function withinTransaction<T>(fn: () => Promise<T>): Promise<T> {
  const mark = { open: true };
  return transactions.run(mark, fn).finally(() => {
    mark.open = false;
  });
}

export function isInTransaction(): boolean {
  return transactions.getStore()?.open === true;
}

export function assertOutsideTransaction(operation: string): void {
  if (transactions.getStore()?.open) {
    throw new Error(
      `${operation} cannot run inside a database transaction; do it before the transaction or after it commits`,
    );
  }
}
