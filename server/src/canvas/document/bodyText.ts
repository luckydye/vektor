import * as Y from "yjs";
import { BODY_FIELD, bodyDoc } from "#canvas/document/format/object.ts";
import { htmlToDoc } from "#documents/schema/parse.ts";
import { fragmentToNodes } from "#documents/schema/yDecode.ts";
import { applyDocToFragment } from "#documents/schema/yEncode.ts";
import { renderMessageMarkdown, tiptapJsonToMarkdown } from "#utils/markdown.ts";

export function bodyMarkdown(state: Uint8Array | null): string {
  if (!state) return "";
  return fragmentMarkdown(bodyDoc(state).getXmlFragment(BODY_FIELD));
}

export function fragmentMarkdown(fragment: Y.XmlFragment): string {
  return tiptapJsonToMarkdown({ type: "doc", content: fragmentToNodes(fragment) });
}

export function writeBodyMarkdown(doc: Y.Doc, markdown: string): void {
  applyDocToFragment(
    doc.getXmlFragment(BODY_FIELD),
    htmlToDoc(renderMessageMarkdown(markdown)),
  );
}

export function bodyFromMarkdown(markdown: string, clientID?: number): Uint8Array {
  const doc = new Y.Doc();
  if (clientID !== undefined) doc.clientID = clientID;
  writeBodyMarkdown(doc, markdown);
  return Y.encodeStateAsUpdate(doc);
}
