/**
 * The space's write counter, and the one door every document write goes through.
 *
 * `document.change_seq` is the document's entity tag. It only works while every
 * write moves it, so writers call `touchDocument` rather than updating the row.
 * The core owns the counter and the write; this module keeps the exported types
 * and the in-process tree/property version counters.
 */

import type { SQL } from "drizzle-orm";
import { invoke } from "#core/client.ts";
import type { SpaceStore } from "#db/client/store.ts";
import type { document } from "#db/schema/space.ts";
import type { StoredDocumentContent } from "./documentContent.ts";

export type DocumentWriteResult = { ok: true; changeSeq: number } | { ok: false };

/** Different answers, and different status codes. */
export type DocumentWriteOutcome<T> =
  | { ok: true; document: T }
  | { ok: false; reason: "missing" | "conflict" };

/** A column takes a value or a SQL expression over its current one. */
export type DocumentWriteValues = Omit<
  {
    [K in keyof typeof document.$inferInsert]?: (typeof document.$inferInsert)[K] | SQL;
  },
  "id" | "changeSeq" | "content" | "contentKey"
> & {
  /** From `storeDocumentContent`, before the transaction, since spilling it is external I/O. */
  content?: StoredDocumentContent;
};

/** Take the next value from the space's counter, in the caller's transaction. */
export async function nextChangeSeq(s: SpaceStore): Promise<number> {
  return invoke<number>(s, "documents.nextChangeSeq");
}

/**
 * Write a document and move its sequence, optionally only while it still sits at
 * one of `expected`. Zero rows updated is the conflict.
 */
export async function touchDocument(
  s: SpaceStore,
  id: string,
  values: DocumentWriteValues,
  expected?: number[],
  _guard?: SQL,
): Promise<DocumentWriteResult> {
  return invoke<DocumentWriteResult>(s, "documents.touch", { id, ...values, expected });
}

/**
 * Write several documents at one sequence.
 *
 * They changed together, so they share the value — and it is one statement
 * rather than one per document.
 */
export async function touchDocuments(
  s: SpaceStore,
  ids: string[],
  values: Omit<DocumentWriteValues, "content">,
): Promise<void> {
  if (ids.length === 0) return;
  await invoke(s, "documents.touchMany", { ids, ...values });
}

/** Delete a document, optionally only while it still sits at one of `expected`. */
export async function deleteDocumentRow(
  s: SpaceStore,
  id: string,
  expected?: number[],
): Promise<boolean> {
  return invoke<boolean>(s, "documents.deleteRow", { id, expected });
}

/**
 * Bumped whenever a document row changes in a way the tree walk reads: created,
 * deleted, moved, archived or restored, or retyped.
 */
const documentTreeVersions = new Map<string, number>();

export function documentTreeVersion(spaceId: string): number {
  return documentTreeVersions.get(spaceId) ?? 0;
}

/**
 * Bumped whenever a stored property row is written, so a cached key list is
 * rebuilt instead of waiting out its TTL.
 */
const propertyKeyVersions = new Map<string, number>();

export function propertyKeyVersion(spaceId: string): number {
  return propertyKeyVersions.get(spaceId) ?? 0;
}

export function propertyKeysChanged(spaceId: string): void {
  propertyKeyVersions.set(spaceId, propertyKeyVersion(spaceId) + 1);
}

export function documentTreeChanged(spaceId: string): void {
  documentTreeVersions.set(spaceId, documentTreeVersion(spaceId) + 1);
}
