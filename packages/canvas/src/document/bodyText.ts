import * as Y from "yjs";
import { canvasPlatform } from "#canvas-lib/platform.ts";
import { BLANK } from "#canvas-lib/render/textLayout.ts";
import { BODY_FIELD, bodyDoc } from "./format/object.ts";

interface BodyNode {
  type: string;
  content?: unknown[];
}

export function bodyMarkdown(state: Uint8Array | null): string {
  if (!state) return "";
  return fragmentMarkdown(bodyDoc(state).getXmlFragment(BODY_FIELD));
}

export function fragmentMarkdown(fragment: Y.XmlFragment): string {
  const platform = canvasPlatform();
  const nodes = platform.documents.fragmentToNodes(fragment) as BodyNode[];
  const blank = (node: BodyNode) => node.type === "paragraph" && !node.content?.length;
  return platform.markdown.tiptapJsonToMarkdown({
    type: "doc",
    content: nodes.every(blank)
      ? []
      : nodes.map((node) =>
          blank(node) ? { ...node, content: [{ type: "text", text: BLANK }] } : node,
        ),
  });
}

export function writeBodyMarkdown(doc: Y.Doc, markdown: string): void {
  const platform = canvasPlatform();
  platform.documents.applyDocToFragment(
    doc.getXmlFragment(BODY_FIELD),
    platform.documents.htmlToDoc(
      platform.markdown.renderMessageMarkdown(markdown).replaceAll(BLANK, ""),
    ),
  );
}

export function bodyFromMarkdown(markdown: string, clientID?: number): Uint8Array {
  const doc = new Y.Doc();
  if (clientID !== undefined) doc.clientID = clientID;
  writeBodyMarkdown(doc, markdown);
  return Y.encodeStateAsUpdate(doc);
}
