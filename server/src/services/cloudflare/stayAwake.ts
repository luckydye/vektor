import { every } from "#utils/every.ts";
import type { RunningCore } from "./core.ts";

/** An object without requests is gone after about a minute; only an alarm counts as one. */
const KEEP_ALIVE_INTERVAL_MS = 30_000;

/** Keeps the space's object until the returned function is called. */
export function stayAwake(core: RunningCore): () => void {
  return every(KEEP_ALIVE_INTERVAL_MS, () => core.wakeAt(new Date()));
}
