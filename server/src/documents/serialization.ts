import * as Y from "yjs";
import { codeToDoc, htmlToDoc } from "./schema/parse.ts";
import { docToHtml } from "./schema/render.ts";
import { type DocNode, textOf } from "./schema/specs.ts";
import { yDocToDoc } from "./schema/yDecode.ts";
import { docToYDoc } from "./schema/yEncode.ts";

export type CollaborationContentFormat = "html" | "source-code";

function sourceCode(doc: Y.Doc): string {
  const block = yDocToDoc(doc).content?.find((node) => node.type === "codeBlock");
  return textOf(block);
}

export function toCleanHtml(doc: Y.Doc): string {
  return docToHtml(yDocToDoc(doc));
}

export function docNodeFromContent(
  format: CollaborationContentFormat,
  content: string,
): DocNode {
  if (format === "source-code") return codeToDoc(content, "javascript");
  return htmlToDoc(content);
}

export function docFromContent(
  format: CollaborationContentFormat,
  content: string,
): Y.Doc {
  return docToYDoc(docNodeFromContent(format, content));
}

export function contentFromDoc(format: CollaborationContentFormat, doc: Y.Doc): string {
  if (format === "source-code") return sourceCode(doc);
  return toCleanHtml(doc);
}

export function docFromUpdate(update: Uint8Array): Y.Doc {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, update);
  return doc;
}
