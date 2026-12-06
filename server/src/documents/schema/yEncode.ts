import * as Y from "yjs";
import { withPinnedYjsSeed } from "#documents/yjsSeed.ts";
import {
  type Attrs,
  type DocMark,
  type DocNode,
  defaultAttrs,
  markSpec,
} from "./specs.ts";

export function docToYDoc(doc: DocNode): Y.Doc {
  const ydoc = new Y.Doc();
  withPinnedYjsSeed(ydoc, () => {
    applyDocToFragment(ydoc.getXmlFragment("default"), doc);
  });
  return ydoc;
}

export function applyDocToFragment(fragment: Y.XmlFragment, doc: DocNode): void {
  const nodes = docNodesToY(doc.content ?? []);
  const replace = () => {
    if (fragment.length > 0) fragment.delete(0, fragment.length);
    fragment.insert(0, nodes);
  };
  const ydoc = fragment.doc;
  if (ydoc) ydoc.transact(replace);
  else replace();
}

export function docNodesToY(nodes: DocNode[]): (Y.XmlElement | Y.XmlText)[] {
  const out: (Y.XmlElement | Y.XmlText)[] = [];
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i] as DocNode;
    if (node.type !== "text") {
      out.push(elementToY(node));
      continue;
    }
    const run: DocNode[] = [];
    while (i < nodes.length && nodes[i]?.type === "text") {
      run.push(nodes[i] as DocNode);
      i++;
    }
    i--;
    out.push(textNodesToY(run));
  }
  return out;
}

function elementToY(node: DocNode): Y.XmlElement {
  const element = new Y.XmlElement(node.type);
  for (const [name, value] of Object.entries(node.attrs ?? {})) {
    if (value === null || value === undefined) continue;
    element.setAttribute(name, value as string);
  }
  element.insert(0, docNodesToY(node.content ?? []));
  return element;
}

function textNodesToY(nodes: DocNode[]): Y.XmlText {
  const text = new Y.XmlText();
  text.applyDelta(
    nodes.map((node) => ({
      insert: node.text ?? "",
      attributes: markAttributes(node.marks),
    })),
  );
  return text;
}

function markAttributes(marks: DocMark[] | undefined): Record<string, Attrs> {
  const attributes: Record<string, Attrs> = {};
  for (const mark of marks ?? []) {
    const spec = markSpec(mark.type);
    attributes[mark.type] = spec
      ? { ...defaultAttrs(spec), ...(mark.attrs ?? {}) }
      : { ...(mark.attrs ?? {}) };
  }
  return attributes;
}
