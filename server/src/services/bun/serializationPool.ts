import * as Y from "yjs";
import { deserializeDoc, serializeDoc } from "#core/native/addon.ts";
import type { CollaborationContentFormat } from "#documents/serialization.ts";
import type { DocSerializer } from "#services/services.ts";

async function serializeDocContent(
  format: CollaborationContentFormat,
  doc: Y.Doc,
  options?: { sanitize?: boolean },
): Promise<string> {
  try {
    const update = Buffer.from(Y.encodeStateAsUpdate(doc));
    return await serializeDoc(format, update, options?.sanitize ?? false);
  } catch (error) {
    throw new Error("Serializing a document failed", { cause: error });
  }
}

async function deserializeDocContent(
  format: CollaborationContentFormat,
  content: string,
): Promise<Y.Doc> {
  try {
    const update = await deserializeDoc(format, content);
    const doc = new Y.Doc();
    Y.applyUpdate(doc, new Uint8Array(update));
    return doc;
  } catch (error) {
    throw new Error("Deserializing a document failed", { cause: error });
  }
}

export const poolDocSerializer: DocSerializer = {
  serialize: serializeDocContent,
  deserialize: deserializeDocContent,
};

export function stopSerializationPool(): void {}
