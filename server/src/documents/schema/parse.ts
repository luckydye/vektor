import {
  decodeHtmlEntities,
  type HtmlNode,
  type HtmlTagNode,
  parseHtml,
  reconstructNode,
  SyntaxKind,
} from "#utils/html.ts";
import { TagElement } from "./element.ts";
import { normalizeDocument } from "./normalize.ts";
import {
  type AttrSpec,
  type Attrs,
  addMark,
  attrDefault,
  CONTENT_CONTAINER_TAGS,
  type DocMark,
  type DocNode,
  IGNORED_TAGS,
  isHtmlBlockTag,
  MATCHERS,
  type Matcher,
  matches,
  type NodeSpec,
  nodeSpec,
  type SpecElement,
  STYLE_MATCHERS,
} from "./specs.ts";

interface ParseContext {
  marks: DocMark[];
  contained: boolean;
  inline: boolean;
}

export function htmlToDoc(html: string): DocNode {
  const content: DocNode[] = [];
  parseInto(content, parseHtml(html), { marks: [], contained: false, inline: false });
  return normalizeDocument({ type: "doc", content });
}

export function codeToDoc(code: string, language: string): DocNode {
  return {
    type: "doc",
    content: [
      {
        type: "codeBlock",
        attrs: { language },
        ...(code ? { content: [{ type: "text", text: code }] } : {}),
      },
    ],
  };
}

function parseInto(out: DocNode[], nodes: HtmlNode[], ctx: ParseContext): void {
  for (const node of nodes) {
    if (node.type === SyntaxKind.Text) appendText(out, node.value, ctx);
    else if (node.type === SyntaxKind.Tag) parseTag(out, node, ctx);
  }
}

function parseTag(out: DocNode[], tag: HtmlTagNode, ctx: ParseContext): void {
  const name = tag.name.toLowerCase();
  if (name.startsWith("!")) return;

  const el = new TagElement(tag);
  for (const { spec, matcher } of MATCHERS) {
    if (!matches(matcher, el)) continue;
    if (spec.kind === "mark") {
      const attrs = readAttrs(spec.attrs, matcher, el);
      parseInto(out, tag.body ?? [], {
        ...ctx,
        marks: addMark(ctx.marks, { type: spec.name, ...attrs }),
        contained: ctx.contained || isContainer(el),
      });
    } else {
      out.push(buildNode(spec, matcher, el, tag, ctx));
    }
    return;
  }

  if (isHtmlBlockTag(name) && !ctx.contained) {
    out.push({
      type: "customBlock",
      attrs: { blockType: "html", props: { html: reconstructNode(tag) } },
    });
    return;
  }
  if (IGNORED_TAGS.has(name)) return;

  let marks = ctx.marks;
  for (const { spec, style } of STYLE_MATCHERS) {
    if (el.style(style.property) === style.value) {
      marks = addMark(marks, { type: spec.name });
    }
  }
  parseInto(out, tag.body ?? [], {
    ...ctx,
    marks,
    contained: ctx.contained || isContainer(el),
  });
}

function isContainer(el: SpecElement): boolean {
  return CONTENT_CONTAINER_TAGS.has(el.tag) || el.attr("data-type") !== null;
}

function buildNode(
  spec: NodeSpec,
  matcher: Matcher,
  el: SpecElement,
  tag: HtmlTagNode,
  ctx: ParseContext,
): DocNode {
  const node: DocNode = { type: spec.name, ...readAttrs(spec.attrs, matcher, el) };

  if (spec.verbatim) {
    const text = verbatimText(tag);
    if (text) node.content = [{ type: "text", text }];
    return node;
  }
  if (!spec.content) return node;

  const content: DocNode[] = [];
  parseInto(content, tag.body ?? [], {
    marks: spec.marks === "" ? [] : ctx.marks,
    contained: ctx.contained || isContainer(el),
    inline: spec.content === "inline*" || spec.content === "text*",
  });
  if (content.length > 0) node.content = content;
  return node;
}

function readAttrs(
  specAttrs: Record<string, AttrSpec> | undefined,
  matcher: Matcher,
  el: SpecElement,
): { attrs?: Attrs } {
  if (!specAttrs) {
    const derived = matcher.attrs?.(el);
    return derived ? { attrs: derived } : {};
  }

  const attrs: Attrs = {};
  for (const [name, attr] of Object.entries(specAttrs)) {
    attrs[name] = attrDefault(attr);
  }
  Object.assign(attrs, matcher.attrs?.(el) ?? {});
  for (const [name, attr] of Object.entries(specAttrs)) {
    const value = attr.parse ? attr.parse(el) : rawAttr(el, name);
    if (value !== null && value !== undefined) attrs[name] = value;
  }
  return { attrs };
}

function rawAttr(el: SpecElement, name: string): unknown {
  const value = el.attr(name);
  if (value === null) return null;
  if (/^[+-]?(?:\d*\.)?\d+$/.test(value)) return Number(value);
  if (value === "true") return true;
  if (value === "false") return false;
  return value;
}

function verbatimText(tag: HtmlTagNode): string {
  const body = tag.body ?? [];
  const text = collectText(body);
  const first = body[0];
  const leadingNewline = first?.type === SyntaxKind.Text && first.value.startsWith("\n");
  return leadingNewline ? text.slice(1) : text;
}

function collectText(nodes: HtmlNode[]): string {
  let out = "";
  for (const node of nodes) {
    if (node.type === SyntaxKind.Text) out += decodeHtmlEntities(node.value);
    else if (node.type === SyntaxKind.Tag) out += collectText(node.body ?? []);
  }
  return out;
}

function appendText(out: DocNode[], raw: string, ctx: ParseContext): void {
  const text = decodeHtmlEntities(raw);
  if (!text) return;
  if (!text.trim() && !ctx.inline) return;

  out.push({
    type: "text",
    ...(ctx.marks.length > 0 ? { marks: ctx.marks } : {}),
    text,
  });
}
