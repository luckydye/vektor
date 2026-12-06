import { invoke } from "#core/client.ts";
import type { SpaceStore } from "#db/client/store.ts";
import {
  type DocumentPropertyPatch,
  normalizeDocumentPropertyPatch,
  type SpaceProperty,
} from "#documents/properties.ts";
import { authorizeTriggerWrites } from "./propertyTriggers.ts";

export interface PatchDocumentPropertiesResult {
  slug?: string;
  /** The condition named a sequence the document had already moved past. */
  conflict?: true;
  changeSeq?: number;
}

type CorePatchResult = {
  slug: string | null;
  conflict: boolean;
  changeSeq: number | null;
};

function toPatchResult(result: CorePatchResult): PatchDocumentPropertiesResult {
  if (result.conflict) return { conflict: true };
  return {
    ...(result.slug ? { slug: result.slug } : {}),
    ...(result.changeSeq != null ? { changeSeq: result.changeSeq } : {}),
  };
}

/**
 * Insert a property only while no document in the space carries that key and
 * value. Returns whether it landed.
 *
 * The `NOT EXISTS` is inside the insert: one statement, and SQLite admits one
 * writer at a time, so the loser's subquery sees the winner's committed row.
 * Checking and then inserting would leave a gap. Call inside the transaction
 * that creates the document, so a refusal rolls it back.
 */
export async function insertUniqueProperty(
  s: SpaceStore,
  documentId: string,
  key: string,
  value: string,
): Promise<boolean> {
  return invoke<boolean>(s, "properties.insertUnique", {
    documentId,
    key,
    value,
  });
}

/**
 * Apply one document property patch as a single persistence operation.
 *
 * The complete patch is normalized before the transaction starts. Property
 * rows, audit entries, and the document timestamp then commit together; the
 * realtime layer receives one change describing the whole batch, and search is
 * refreshed once after commit.
 */
export async function patchDocumentProperties(
  s: SpaceStore,
  documentId: string,
  patch: DocumentPropertyPatch,
  userId?: string,
  expected?: number[],
): Promise<PatchDocumentPropertiesResult> {
  const operations = normalizeDocumentPropertyPatch(patch);
  if (operations.length === 0) return {};
  await authorizeTriggerWrites(s, documentId, operations, userId);

  const result = await invoke<CorePatchResult>(
    s,
    "documents.patchProperties",
    { id: documentId, patch, expected },
    userId ? { userId } : undefined,
  );
  return toPatchResult(result);
}

/** Thrown when a column rename would land on a name the database already uses. */
export class PropertyRenameConflictError extends Error {}

/**
 * Rename a database column: the key on every row and the column in `_schema`,
 * in one transaction. Archived rows are included, so restoring one brings no old key back.
 * Returns the rewritten `_schema`, or `undefined` when the database declares none.
 */
export async function renameDatabaseColumn(
  s: SpaceStore,
  databaseId: string,
  from: string,
  to: string,
  userId?: string,
): Promise<string | undefined> {
  try {
    const schemaJson = await invoke<string | null>(
      s,
      "properties.renameColumn",
      { databaseId, from, to },
      userId ? { userId } : undefined,
    );
    return schemaJson ?? undefined;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.startsWith("conflict:")) {
      throw new PropertyRenameConflictError(message.slice("conflict:".length).trim());
    }
    throw error;
  }
}

/**
 * The property keys used in a space, with their types. A key only archived
 * documents hold is left out; spellings are weighed over every stored row.
 */
export async function listSpaceProperties(
  s: SpaceStore,
  options: { parentId?: string } = {},
): Promise<SpaceProperty[]> {
  return invoke<SpaceProperty[]>(s, "documents.properties", {
    parentId: options.parentId,
  });
}

/**
 * The distinct values non-archived documents hold for one property key, in
 * every spelling of it, with multi-value rows unpacked, most-used first. `prefix` matches
 * case-insensitively; `minDocuments` drops values too rare to be worth suggesting.
 */
export async function listPropertyValues(
  s: SpaceStore,
  key: string,
  options: { prefix: string; limit: number; minDocuments: number },
): Promise<{ values: string[]; hasMore: boolean }> {
  return invoke<{ values: string[]; hasMore: boolean }>(s, "properties.listValues", {
    key,
    prefix: options.prefix,
    limit: options.limit,
    minDocuments: options.minDocuments,
  });
}
