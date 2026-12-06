import { markSurvivesSerialization } from "./render.ts";
import {
  type Attrs,
  addMark,
  type DocMark,
  type DocNode,
  defaultAttrs,
  groupMembers,
  HEADING_LEVELS,
  markSpec,
  type NodeSpec,
  nodeSpec,
} from "./specs.ts";

interface Term {
  options: string[];
  min: number;
  max: number;
}

const termCache = new Map<string, Term[]>();

export function contentTerms(expression: string | undefined): Term[] {
  if (!expression) return [];
  const cached = termCache.get(expression);
  if (cached) return cached;

  const terms: Term[] = [];
  for (const token of expression.match(/\([^)]*\)[+*?]?|[^\s()]+/g) ?? []) {
    const quantifier = /[+*?]$/.test(token) ? token.slice(-1) : "";
    const body = (quantifier ? token.slice(0, -1) : token).replace(/^\(|\)$/g, "");
    const names = body
      .split("|")
      .map((name) => name.trim())
      .filter(Boolean);
    terms.push({
      options: names.flatMap((name) => (nodeSpec(name) ? [name] : groupMembers(name))),
      min: quantifier === "*" || quantifier === "?" ? 0 : 1,
      max: quantifier === "+" || quantifier === "*" ? Number.POSITIVE_INFINITY : 1,
    });
  }

  termCache.set(expression, terms);
  return terms;
}

function accepts(terms: Term[], name: string): boolean {
  return terms.some((term) => term.options.includes(name));
}

function preferredOption(options: string[]): string | undefined {
  return options.includes("paragraph") ? "paragraph" : options[0];
}

function emptyNode(name: string, depth = 0): DocNode | null {
  const spec = nodeSpec(name);
  if (!spec || depth > 4) return null;

  const node: DocNode = { type: name };
  const attrs = defaultAttrs(spec);
  if (Object.keys(attrs).length > 0) node.attrs = attrs;
  const content: DocNode[] = [];
  for (const term of contentTerms(spec.content)) {
    for (let i = 0; i < term.min; i++) {
      const option = preferredOption(term.options);
      const child = option ? emptyNode(option, depth + 1) : null;
      if (child) content.push(child);
    }
  }
  if (content.length > 0) node.content = content;
  return node;
}

function findWrapping(options: string[], name: string): string[] | null {
  const seen = new Set<string>();
  let frontier: string[][] = options.map((option) => [option]);

  for (let depth = 0; depth < 3 && frontier.length > 0; depth++) {
    const next: string[][] = [];
    for (const chain of frontier) {
      const candidate = chain[chain.length - 1] as string;
      if (seen.has(candidate)) continue;
      seen.add(candidate);

      const spec = nodeSpec(candidate);
      if (!spec?.content) continue;
      const terms = contentTerms(spec.content);
      if (accepts(terms, name)) return chain;
      for (const option of terms[0]?.options ?? []) next.push([...chain, option]);
    }
    frontier = next;
  }
  return null;
}

function fitContent(terms: Term[], children: DocNode[], depth: number): DocNode[] {
  if (terms.length === 0) return [];

  const out: DocNode[] = [];
  const created = new Set<DocNode>();
  let index = 0;
  let used = 0;
  let openChain = "";

  const place = (child: DocNode): boolean => {
    let term = index;
    let count = used;
    while (term < terms.length) {
      const current = terms[term] as Term;
      if (count < current.max && current.options.includes(child.type)) {
        index = term;
        used = count + 1;
        out.push(child);
        return true;
      }
      if (count < current.min) return false;
      term++;
      count = 0;
    }
    return false;
  };

  const reachable = (): string[] => {
    const options: string[] = [];
    let count = used;
    for (let term = index; term < terms.length; term++) {
      const current = terms[term] as Term;
      if (count < current.max) options.push(...current.options);
      if (count < current.min) break;
      count = 0;
    }
    return options;
  };

  for (const child of children) {
    const previousChain = openChain;
    openChain = "";
    if (place(child)) continue;

    const wrapping = findWrapping(reachable(), child.type);
    if (wrapping) {
      const chain = wrapping.join(">");
      const reopened =
        previousChain === chain ? innermost(out[out.length - 1], wrapping.length) : null;
      if (reopened) {
        reopened.content?.push(child);
        openChain = chain;
        continue;
      }
      const wrapper = buildWrapper(wrapping, child);
      if (wrapper && place(wrapper)) {
        created.add(wrapper);
        openChain = chain;
        continue;
      }
    }

    const required = terms[index];
    if (required && used < required.min) {
      const filler = preferredOption(required.options);
      const node = filler ? emptyNode(filler) : null;
      if (node && place(node) && place(child)) continue;
    }
  }

  for (let term = index; term < terms.length; term++) {
    const current = terms[term] as Term;
    const already = term === index ? used : 0;
    for (let i = already; i < current.min; i++) {
      const option = preferredOption(current.options);
      const node = option ? emptyNode(option) : null;
      if (node) out.push(node);
    }
  }

  return out.map((node) =>
    created.has(node) ? (normalizeNode(node, depth) ?? node) : node,
  );
}

function buildWrapper(chain: string[], child: DocNode): DocNode | null {
  let node: DocNode | null = null;
  for (let i = chain.length - 1; i >= 0; i--) {
    const spec = nodeSpec(chain[i] as string);
    if (!spec) return null;
    const attrs = defaultAttrs(spec);
    const wrapper: DocNode = { type: spec.name };
    if (Object.keys(attrs).length > 0) wrapper.attrs = attrs;
    wrapper.content = [node ?? child];
    node = wrapper;
  }
  return node;
}

function innermost(node: DocNode | undefined, depth: number): DocNode | null {
  let current = node;
  for (let level = 1; level < depth; level++) current = current?.content?.[0];
  return current ?? null;
}

export function normalizeDocument(doc: DocNode): DocNode {
  return (
    normalizeNode(doc) ?? {
      type: "doc",
      content: [emptyNode("paragraph") as DocNode],
    }
  );
}

function normalizeNode(node: DocNode, depth = 0): DocNode | null {
  if (node.type === "text") {
    if (!node.text) return null;
    const marks = normalizeMarks(node.marks);
    return marks ? { ...node, marks } : withoutMarks(node);
  }

  const spec = nodeSpec(node.type);
  if (!spec || depth > 64) return null;

  const result: DocNode = { type: node.type };
  const attrs = normalizeAttrs(spec, node.attrs);
  if (attrs) result.attrs = attrs;
  const marks = spec.inline ? normalizeMarks(node.marks) : undefined;
  if (marks) result.marks = marks;

  const terms = contentTerms(spec.content);
  if (terms.length === 0) return result;

  let children = (node.content ?? [])
    .map((child) => normalizeNode(child, depth + 1))
    .filter((child): child is DocNode => child !== null);

  const inlineContent = accepts(terms, "text");
  if (inlineContent) children = children.flatMap(inlineContentOf);
  if (spec.marks === "") children = children.map(withoutMarks);
  if (!spec.verbatim) children = collapseWhitespace(children, inlineContent);

  const content = mergeText(fitContent(terms, children, depth + 1));
  if (content.length > 0) result.content = content;
  return result;
}

function normalizeMarks(marks: DocMark[] | undefined): DocMark[] | undefined {
  if (!marks?.length) return undefined;
  let set: DocMark[] = [];
  for (const mark of marks) {
    if (markSpec(mark.type) && markSurvivesSerialization(mark)) set = addMark(set, mark);
  }
  return set.length > 0 ? set : undefined;
}

function normalizeAttrs(spec: NodeSpec, attrs: Attrs | undefined): Attrs | undefined {
  if (!spec.attrs) return undefined;
  const normalized: Attrs = { ...defaultAttrs(spec), ...(attrs ?? {}) };
  for (const key of Object.keys(normalized)) {
    if (!(key in spec.attrs)) delete normalized[key];
  }
  if (spec.name === "heading") {
    const level = Number(normalized.level);
    normalized.level = HEADING_LEVELS.includes(level) ? level : HEADING_LEVELS[0];
  }
  return normalized;
}

function inlineContentOf(node: DocNode): DocNode[] {
  if (node.type === "text") return [node];
  const spec = nodeSpec(node.type);
  if (spec?.inline) return [node];
  return (node.content ?? []).flatMap(inlineContentOf);
}

function withoutMarks(node: DocNode): DocNode {
  if (!node.marks) return node;
  const { marks: _dropped, ...rest } = node;
  return rest;
}

function collapseWhitespace(children: DocNode[], inline: boolean): DocNode[] {
  const out: DocNode[] = [];
  for (const child of children) {
    if (child.type !== "text") {
      out.push(child);
      continue;
    }
    let text = (child.text ?? "").replace(/[ \t\r\n\f]+/g, " ");
    if (text.startsWith(" ") && startsTextRun(out[out.length - 1], inline)) {
      text = text.slice(1);
    }
    if (text) out.push({ ...child, text });
  }
  return out;
}

function startsTextRun(previous: DocNode | undefined, inline: boolean): boolean {
  if (!previous) return true;
  if (previous.type === "hardBreak") return true;
  if (previous.type === "text") return (previous.text ?? "").endsWith(" ");
  return !inline && !nodeSpec(previous.type)?.inline;
}

function mergeText(children: DocNode[]): DocNode[] {
  const out: DocNode[] = [];
  for (const child of children) {
    const previous = out[out.length - 1];
    if (
      child.type === "text" &&
      previous?.type === "text" &&
      sameMarks(previous.marks, child.marks)
    ) {
      previous.text = (previous.text ?? "") + (child.text ?? "");
      continue;
    }
    out.push(child);
  }
  return out.filter((child) => child.type !== "text" || child.text);
}

function sameMarks(a: DocMark[] | undefined, b: DocMark[] | undefined): boolean {
  const left = a ?? [];
  const right = b ?? [];
  if (left.length !== right.length) return false;
  return left.every(
    (mark, index) =>
      mark.type === right[index]?.type &&
      JSON.stringify(markAttrsOf(mark)) === JSON.stringify(markAttrsOf(right[index])),
  );
}

function markAttrsOf(mark: DocMark | undefined): Attrs {
  if (!mark) return {};
  const spec = markSpec(mark.type);
  return { ...(spec ? defaultAttrs(spec) : {}), ...(mark.attrs ?? {}) };
}
