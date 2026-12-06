/**
 * The space's write counter and the document-write result types.
 *
 * `document.change_seq` is the document's entity tag. The core owns the
 * counter and every document write; this module only keeps the types callers
 * share and the one counter call the canvas store still makes.
 */

import { invoke } from "#core/client.ts";
import type { SpaceStore } from "#db/client/store.ts";

export type DocumentWriteResult = { ok: true; changeSeq: number } | { ok: false };

/** Different answers, and different status codes. */
export type DocumentWriteOutcome<T> =
  | { ok: true; document: T }
  | { ok: false; reason: "missing" | "conflict" };

/** Take the next value from the space's counter, in the caller's transaction. */
export async function nextChangeSeq(s: SpaceStore): Promise<number> {
  return invoke<number>(s, "documents.nextChangeSeq");
}
