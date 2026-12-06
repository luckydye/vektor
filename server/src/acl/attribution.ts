import { AsyncLocalStorage } from "node:async_hooks";
import type { Attribution } from "#acl/apps.ts";

const storage = new AsyncLocalStorage<{ attribution: Attribution | null }>();

export function withAttributionScope<R>(handler: () => R): R {
  return storage.run({ attribution: null }, handler);
}

export function noteRequestAttribution(attribution: Attribution): void {
  const scope = storage.getStore();
  if (scope) scope.attribution = attribution;
}

export function currentAttribution(): Attribution | null {
  return storage.getStore()?.attribution ?? null;
}
