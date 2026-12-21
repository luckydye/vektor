import type { SpaceStore } from "#db/client/store.ts";

export interface SpaceWork {
  name: string;
  run(store: SpaceStore, now: Date): Promise<void>;
  nextAt(store: SpaceStore, now: Date): Promise<Date | null>;
}
