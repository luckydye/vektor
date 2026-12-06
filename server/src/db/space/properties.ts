import { invoke } from "#core/client.ts";
import type { SpaceStore } from "#db/client/store.ts";
import {
  type DocumentPropertyPatch,
  normalizeDocumentPropertyPatch,
  type SpaceProperty,
} from "#documents/properties.ts";
import { authorizeTriggerWrites } from "./propertyTriggers.ts";

interface PatchDocumentPropertiesResult {
  slug?: string;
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

export class PropertyRenameConflictError extends Error {}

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

export async function listSpaceProperties(
  s: SpaceStore,
  options: { parentId?: string } = {},
): Promise<SpaceProperty[]> {
  return invoke<SpaceProperty[]>(s, "documents.properties", {
    parentId: options.parentId,
  });
}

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
