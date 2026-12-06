export type Attrs = Record<string, unknown>;

export interface DocMark {
  type: string;
  attrs?: Attrs;
}

export interface DocNode {
  type: string;
  attrs?: Attrs;
  content?: DocNode[];
  text?: string;
  marks?: DocMark[];
}

export interface SpecElement {
  readonly tag: string;
  attr(name: string): string | null;
  style(property: string): string;
  text(): string;
  children(): SpecElement[];
}

export type HtmlAttrs = Record<string, string | number | null | undefined>;

export interface AttrSpec {
  default: unknown | (() => unknown);
  parse?: (el: SpecElement) => unknown;
  render?: (value: unknown, attrs: Attrs) => HtmlAttrs;
  rendered?: boolean;
}

export interface Matcher {
  tag: string;
  has?: Record<string, string | true>;
  without?: { attr: string; startsWith?: string; contains?: string };
  guard?: (el: SpecElement) => boolean;
  attrs?: (el: SpecElement) => Attrs;
  priority?: number;
}

export interface StyleMatcher {
  property: string;
  value: string;
}

export const CONTENT_HOLE = Symbol("content");

export type RenderChild = RenderTree | string | typeof CONTENT_HOLE;

export interface RenderTree {
  tag: string;
  attrs?: HtmlAttrs;
  children?: RenderChild[];
}

export interface RenderContext {
  attrs: Attrs;
  html: HtmlAttrs;
  node?: DocNode;
}

interface CommonSpec {
  name: string;
  attrs?: Record<string, AttrSpec>;
  match?: Matcher[];
  styles?: StyleMatcher[];
  render?: (ctx: RenderContext) => RenderTree;
  needsNode?: boolean;
}

export interface NodeSpec extends CommonSpec {
  kind: "node";
  group?: string;
  content?: string;
  marks?: string;
  inline?: boolean;
  atom?: boolean;
  defining?: boolean;
  isolating?: boolean;
  draggable?: boolean;
  selectable?: boolean;
  code?: boolean;
  topNode?: boolean;
  verbatim?: boolean;
}

export interface MarkSpec extends CommonSpec {
  kind: "mark";
  excludes?: string;
  code?: boolean;
  keepOnSplit?: boolean;
}

export type Spec = NodeSpec | MarkSpec;

export const INDENT_STEP_EM = 2;
export const MAX_INDENT = 10;
export const HEADING_LEVELS = [1, 2, 3, 4];
export const DEFAULT_COL_WIDTH = 200;
export const CELL_MIN_WIDTH = 25;

const indentAttr: AttrSpec = {
  default: 0,
  parse: (el) => {
    const marginLeft = Number.parseFloat(el.style("margin-left"));
    if (!marginLeft) return 0;
    return Math.min(Math.round(marginLeft / INDENT_STEP_EM), MAX_INDENT);
  },
  render: (value) =>
    value ? { style: `margin-left: ${Number(value) * INDENT_STEP_EM}em` } : {},
};

const textAlignAttr: AttrSpec = {
  default: "",
  parse: (el) => el.style("text-align") || "",
  render: (value) => (value ? { style: `text-align: ${value}` } : {}),
};

function resizableAttrs(): Record<string, AttrSpec> {
  return {
    width: {
      default: null,
      parse: (el) => el.attr("width") || el.style("width") || null,
      render: (value) =>
        value
          ? {
              width: value as string,
              style: `width: ${value}${typeof value === "number" ? "px" : ""}`,
            }
          : {},
    },
    height: {
      default: null,
      parse: (el) => el.attr("height") || el.style("height") || null,
      render: (value) => (value ? { height: value as string } : {}),
    },
    display: {
      default: null,
      parse: (el) => el.attr("data-display") || null,
      render: (value) =>
        value
          ? {
              "data-display": value as string,
              style: value === "full" ? "width: 100%" : "",
            }
          : {},
    },
  };
}

function spanAttr(attribute: string): AttrSpec {
  return {
    default: 1,
    parse: (el) => {
      const span = Number.parseInt(el.attr(attribute) ?? "", 10);
      return Number.isFinite(span) && span > 0 ? span : 1;
    },
  };
}

const colwidthAttr: AttrSpec = {
  default: [DEFAULT_COL_WIDTH],
  parse: (el) => {
    const colwidth = el.attr("colwidth");
    return colwidth
      ? colwidth.split(",").map((width) => Number.parseInt(width, 10))
      : [DEFAULT_COL_WIDTH];
  },
  render: (value) => {
    const widths = value as number[] | null;
    if (!widths) return { style: `width: ${DEFAULT_COL_WIDTH}px` };
    return { colwidth: widths.join(","), style: `width: ${widths[0]}px` };
  },
};

function dataAttr(attribute: string, fallback: unknown = null): AttrSpec {
  return {
    default: fallback,
    parse: (el) => el.attr(attribute) ?? fallback,
    render: (value) => ({ [attribute]: value as string }),
  };
}

function jsonDataAttr(attribute: string): AttrSpec {
  return {
    default: null,
    parse: (el) => {
      const value = el.attr(attribute);
      if (!value) return null;
      try {
        const parsed = JSON.parse(value);
        return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
          ? parsed
          : null;
      } catch {
        return null;
      }
    },
    render: (value) =>
      value && typeof value === "object" ? { [attribute]: JSON.stringify(value) } : {},
  };
}

function pixelDataAttr(attribute: string): AttrSpec {
  return {
    default: null,
    parse: (el) => {
      const value = Number.parseFloat(el.attr(attribute) ?? "");
      return Number.isFinite(value) && value > 0 ? value : null;
    },
    render: (value) =>
      typeof value === "number" && Number.isFinite(value) && value > 0
        ? {
            [attribute]: Math.round(value),
            style: `height: ${Math.round(value)}px`,
          }
        : {},
  };
}

function spreadsheetCellStyleAttr(): AttrSpec {
  const stored = jsonDataAttr("data-style");
  return {
    ...stored,
    render: (value) => {
      if (!value || typeof value !== "object" || Array.isArray(value)) return {};
      const style = value as {
        alignment?: { horizontal?: unknown };
        fill?: { color?: unknown };
        font?: { b?: unknown; color?: unknown; i?: unknown; sz?: unknown };
      };
      const declarations: string[] = [];
      if (typeof style.fill?.color === "string") {
        declarations.push(`background-color: ${style.fill.color}`);
      }
      if (typeof style.font?.color === "string") {
        declarations.push(`color: ${style.font.color}`);
      }
      if (style.font?.b === true) declarations.push("font-weight: 700");
      if (style.font?.i === true) declarations.push("font-style: italic");
      if (typeof style.font?.sz === "number" && Number.isFinite(style.font.sz)) {
        declarations.push(`font-size: ${style.font.sz}px`);
      }
      if (
        style.alignment?.horizontal === "left" ||
        style.alignment?.horizontal === "center" ||
        style.alignment?.horizontal === "right"
      ) {
        declarations.push(`text-align: ${style.alignment.horizontal}`);
      }
      return {
        "data-style": JSON.stringify(value),
        ...(declarations.length > 0 ? { style: declarations.join("; ") } : {}),
      };
    },
  };
}

function hiddenAttr(fallback: unknown): AttrSpec {
  return { default: fallback, parse: () => null, render: () => ({}), rendered: false };
}

function styleAttr(property: string): AttrSpec {
  return {
    default: null,
    parse: (el) => el.style(property) || null,
    render: (value) => (value ? { style: `${property}: ${value}` } : {}),
  };
}

function wrap(tag: string): (ctx: RenderContext) => RenderTree {
  return (ctx) => ({ tag, attrs: ctx.html, children: [CONTENT_HOLE] });
}

function leaf(tag: string): (ctx: RenderContext) => RenderTree {
  return (ctx) => ({ tag, attrs: ctx.html });
}

function todayIso(): string {
  return new Date().toISOString().split("T")[0] as string;
}

function formatDate(value: string): string {
  try {
    return new Date(value).toLocaleDateString("en-AU", {
      year: "numeric",
      month: "long",
      day: "numeric",
    });
  } catch {
    return value;
  }
}

function blockProps(el: SpecElement): unknown {
  const value = el.attr("data-props");
  if (!value) return null;
  try {
    return JSON.parse(decodeURIComponent(value));
  } catch {
    return null;
  }
}

function tableColumns(node: DocNode | undefined): {
  colgroup: RenderTree;
  style: string;
} {
  const row = node?.content?.[0];
  let totalWidth = 0;
  let fixedWidth = true;
  const cols: RenderChild[] = [];

  for (const cell of row?.content ?? []) {
    const colspan = Number(cell.attrs?.colspan ?? 1) || 1;
    const colwidth = cell.attrs?.colwidth as number[] | null | undefined;
    for (let span = 0; span < colspan; span++) {
      const width = colwidth?.[span];
      totalWidth += width || CELL_MIN_WIDTH;
      if (!width) fixedWidth = false;
      cols.push({
        tag: "col",
        attrs: {
          style: width
            ? `width: ${Math.max(width, CELL_MIN_WIDTH)}px`
            : `min-width: ${CELL_MIN_WIDTH}px`,
        },
      });
    }
  }

  return {
    colgroup: { tag: "colgroup", children: cols },
    style: fixedWidth ? `width: ${totalWidth}px` : `min-width: ${totalWidth}px`,
  };
}

const MARKS: MarkSpec[] = [
  {
    kind: "mark",
    name: "link",
    keepOnSplit: false,
    attrs: {
      href: { default: null },
      target: { default: "_blank" },
      rel: { default: "noopener noreferrer nofollow" },
    },
    match: [
      {
        tag: "a",
        has: { href: true },
        without: { attr: "href", contains: "javascript:" },
      },
    ],
    render: (ctx) => ({
      tag: "a",
      attrs: { target: "_blank", rel: "noopener noreferrer nofollow", ...ctx.html },
      children: [CONTENT_HOLE],
    }),
  },
  {
    kind: "mark",
    name: "ticketLink",
    attrs: {
      ticketId: dataAttr("data-ticket-id"),
      connectionLabel: {
        default: null,
        parse: (el) => el.attr("data-connection-id"),
        render: (value) => ({ "data-connection-label": value as string }),
      },
      connectionUrl: {
        default: null,
        parse: (el) => el.attr("data-connection-id"),
        render: (value) => ({ "data-connection-url": value as string }),
      },
      connectionId: dataAttr("data-connection-id"),
    },
    match: [{ tag: "ticket-link" }],
  },
  {
    kind: "mark",
    name: "bold",
    match: [
      { tag: "strong" },
      { tag: "b", guard: (el) => el.style("font-weight") !== "normal" },
    ],
    styles: [
      { property: "font-weight", value: "bold" },
      { property: "font-weight", value: "bolder" },
    ],
    render: wrap("strong"),
  },
  {
    kind: "mark",
    name: "italic",
    match: [
      { tag: "em" },
      { tag: "i", guard: (el) => el.style("font-style") !== "normal" },
    ],
    styles: [{ property: "font-style", value: "italic" }],
    render: wrap("em"),
  },
  {
    kind: "mark",
    name: "strike",
    match: [{ tag: "s" }, { tag: "del" }, { tag: "strike" }],
    styles: [{ property: "text-decoration", value: "line-through" }],
    render: wrap("s"),
  },
  {
    kind: "mark",
    name: "underline",
    match: [{ tag: "u" }],
    styles: [{ property: "text-decoration", value: "underline" }],
  },
  {
    kind: "mark",
    name: "superscript",
    excludes: "superscript subscript",
    match: [{ tag: "sup" }],
    styles: [{ property: "vertical-align", value: "super" }],
  },
  {
    kind: "mark",
    name: "subscript",
    excludes: "subscript superscript",
    match: [{ tag: "sub" }],
    styles: [{ property: "vertical-align", value: "sub" }],
  },
  {
    kind: "mark",
    name: "textStyle",
    attrs: {
      backgroundColor: styleAttr("background-color"),
      color: styleAttr("color"),
    },
    match: [{ tag: "span", has: { style: true } }],
  },
  {
    kind: "mark",
    name: "code",
    excludes: "_",
    code: true,
    match: [{ tag: "code" }],
  },
  {
    kind: "mark",
    name: "commentAnchor",
    attrs: { commentId: dataAttr("data-comment-id") },
    match: [{ tag: "span", has: { "data-comment-id": true } }],
    render: (ctx) => ({
      tag: "span",
      attrs: { ...ctx.html, class: "comment-anchor" },
      children: [CONTENT_HOLE],
    }),
  },
];

const NODES: NodeSpec[] = [
  { kind: "node", name: "doc", topNode: true, content: "block+" },
  { kind: "node", name: "text", group: "inline" },
  {
    kind: "node",
    name: "paragraph",
    group: "block",
    content: "inline*",
    attrs: { indent: indentAttr, textAlign: textAlignAttr },
    match: [{ tag: "p" }],
  },
  {
    kind: "node",
    name: "heading",
    group: "block",
    content: "inline*",
    defining: true,
    attrs: { indent: indentAttr, textAlign: textAlignAttr, level: hiddenAttr(1) },
    match: HEADING_LEVELS.map((level) => ({
      tag: `h${level}`,
      attrs: () => ({ level }),
    })),
    render: (ctx) => {
      const level = Number(ctx.attrs.level);
      const resolved = HEADING_LEVELS.includes(level) ? level : HEADING_LEVELS[0];
      return { tag: `h${resolved}`, attrs: ctx.html, children: [CONTENT_HOLE] };
    },
  },
  {
    kind: "node",
    name: "hardBreak",
    group: "inline",
    inline: true,
    selectable: false,
    match: [{ tag: "br" }],
  },
  {
    kind: "node",
    name: "codeBlock",
    group: "block",
    content: "text*",
    marks: "",
    code: true,
    defining: true,
    verbatim: true,
    attrs: {
      language: {
        default: null,
        rendered: false,
        parse: (el) => {
          const classes = el.children()[0]?.attr("class")?.split(/\s+/) ?? [];
          const language = classes.find((name) => name.startsWith("language-"));
          return language ? language.slice("language-".length) : null;
        },
      },
    },
    match: [{ tag: "pre" }],
    render: (ctx) => ({
      tag: "pre",
      attrs: ctx.html,
      children: [
        {
          tag: "code",
          attrs: ctx.attrs.language ? { class: `language-${ctx.attrs.language}` } : {},
          children: [CONTENT_HOLE],
        },
      ],
    }),
  },
  {
    kind: "node",
    name: "blockquote",
    group: "block",
    content: "block+",
    defining: true,
    match: [{ tag: "blockquote" }],
  },
  {
    kind: "node",
    name: "horizontalRule",
    group: "block",
    match: [{ tag: "hr" }],
  },
  {
    kind: "node",
    name: "bulletList",
    group: "block list",
    content: "listItem+",
    match: [{ tag: "ul" }],
  },
  {
    kind: "node",
    name: "orderedList",
    group: "block list",
    content: "listItem+",
    attrs: {
      start: {
        default: 1,
        parse: (el) => {
          const start = el.attr("start");
          return start ? Number.parseInt(start, 10) : 1;
        },
      },
    },
    match: [{ tag: "ol" }],
  },
  {
    kind: "node",
    name: "listItem",
    content: "paragraph block*",
    defining: true,
    match: [{ tag: "li" }],
  },
  {
    kind: "node",
    name: "taskList",
    group: "block list",
    content: "taskItem+",
    match: [{ tag: "ul", has: { "data-type": "taskList" }, priority: 51 }],
    render: (ctx) => ({
      tag: "ul",
      attrs: { "data-type": "taskList", ...ctx.html },
      children: [CONTENT_HOLE],
    }),
  },
  {
    kind: "node",
    name: "taskItem",
    content: "paragraph (taskList | block)*",
    defining: true,
    attrs: {
      checked: {
        default: false,
        parse: (el) => el.attr("data-checked") === "true",
        render: (value) => ({ "data-checked": String(value) }),
      },
    },
    match: [{ tag: "li", has: { "data-type": "taskItem" }, priority: 51 }],
    render: (ctx) => ({
      tag: "li",
      attrs: { "data-type": "taskItem", ...ctx.html },
      children: [
        {
          tag: "label",
          attrs: { contenteditable: "false" },
          children: [
            {
              tag: "input",
              attrs: { type: "checkbox", ...(ctx.attrs.checked ? { checked: "" } : {}) },
            },
          ],
        },
        { tag: "div", children: [CONTENT_HOLE] },
      ],
    }),
  },
  {
    kind: "node",
    name: "table",
    group: "block",
    content: "tableRow+",
    isolating: true,
    attrs: {
      tableKind: {
        default: null,
        parse: (el) => el.attr("data-table-kind"),
        render: (value) =>
          value === "spreadsheet" ? { "data-table-kind": "spreadsheet" } : {},
      },
    },
    match: [{ tag: "table" }],
    needsNode: true,
    render: (ctx) => {
      const { colgroup, style } = tableColumns(ctx.node);
      return {
        tag: "table",
        attrs: { ...ctx.html, style },
        children: [colgroup, { tag: "tbody", children: [CONTENT_HOLE] }],
      };
    },
  },
  {
    kind: "node",
    name: "tableRow",
    content: "(tableCell | tableHeader)*",
    attrs: {
      dataHeight: pixelDataAttr("data-height"),
    },
    match: [{ tag: "tr" }],
  },
  {
    kind: "node",
    name: "tableHeader",
    content: "block+",
    isolating: true,
    attrs: {
      colspan: spanAttr("colspan"),
      rowspan: spanAttr("rowspan"),
      colwidth: colwidthAttr,
      dataSource: dataAttr("data-source"),
      dataStyle: spreadsheetCellStyleAttr(),
    },
    match: [{ tag: "th" }],
  },
  {
    kind: "node",
    name: "tableCell",
    content: "block+",
    isolating: true,
    attrs: {
      colspan: spanAttr("colspan"),
      rowspan: spanAttr("rowspan"),
      colwidth: colwidthAttr,
      backgroundColor: styleAttr("background-color"),
      dataSource: dataAttr("data-source"),
      dataStyle: spreadsheetCellStyleAttr(),
    },
    match: [{ tag: "td" }],
  },
  {
    kind: "node",
    name: "image",
    group: "block",
    draggable: true,
    attrs: {
      src: { default: null },
      alt: { default: null },
      title: { default: null },
      ...resizableAttrs(),
    },
    match: [
      { tag: "img", has: { src: true }, without: { attr: "src", startsWith: "data:" } },
    ],
  },
  {
    kind: "node",
    name: "video",
    group: "block",
    atom: true,
    attrs: { src: { default: null }, ...resizableAttrs() },
    match: [{ tag: "video", has: { src: true } }],
    render: (ctx) => ({ tag: "video", attrs: { controls: "", ...ctx.html } }),
  },
  {
    kind: "node",
    name: "fileAttachment",
    group: "block",
    atom: true,
    attrs: { src: { default: null }, filename: { default: "file" } },
    match: [{ tag: "file-attachment" }],
  },
  {
    kind: "node",
    name: "figmaEmbed",
    group: "block",
    atom: true,
    draggable: true,
    attrs: { url: dataAttr("data-figma-url"), ...resizableAttrs() },
    match: [{ tag: "figma-embed", has: { "data-figma-url": true } }],
    render: (ctx) => ({
      tag: "figma-embed",
      attrs: ctx.html,
      children: [String(ctx.attrs.url ?? "")],
    }),
  },
  {
    kind: "node",
    name: "extensionView",
    group: "block",
    atom: true,
    draggable: true,
    attrs: {
      extensionId: dataAttr("data-extension-id"),
      routePath: dataAttr("data-route-path"),
    },
    match: [{ tag: "extension-view-block", has: { "data-extension-id": true } }],
  },
  {
    kind: "node",
    name: "columnLayout",
    group: "block",
    content: "columnItem+",
    isolating: true,
    draggable: true,
    attrs: {
      columns: {
        default: 2,
        parse: (el) => Number.parseInt(el.attr("data-columns") || "2", 10),
        render: (value) => ({ "data-columns": value as number }),
      },
    },
    match: [{ tag: "div", has: { "data-type": "column-layout" } }],
    render: (ctx) => ({
      tag: "div",
      attrs: { ...ctx.html, "data-type": "column-layout" },
      children: [CONTENT_HOLE],
    }),
  },
  {
    kind: "node",
    name: "columnItem",
    content: "block+",
    isolating: true,
    match: [{ tag: "div", has: { "data-type": "column-item" } }],
    render: (ctx) => ({
      tag: "div",
      attrs: { ...ctx.html, "data-type": "column-item" },
      children: [CONTENT_HOLE],
    }),
  },
  {
    kind: "node",
    name: "customBlock",
    group: "block",
    atom: true,
    selectable: true,
    draggable: true,
    attrs: {
      blockType: dataAttr("data-block", "html"),
      props: {
        default: null,
        parse: blockProps,
        render: (value) =>
          value === null
            ? {}
            : { "data-props": encodeURIComponent(JSON.stringify(value)) },
      },
    },
    match: [{ tag: "vektor-block" }],
  },
  {
    kind: "node",
    name: "datePicker",
    group: "inline",
    inline: true,
    atom: true,
    attrs: {
      "data-date": {
        default: todayIso,
        parse: (el) => el.attr("data-date") || todayIso(),
      },
    },
    match: [{ tag: "date-picker" }],
    render: (ctx) => {
      const date = String(ctx.attrs["data-date"] ?? todayIso());
      return {
        tag: "date-picker",
        attrs: ctx.html,
        children: [formatDate(date)],
      };
    },
  },
  {
    kind: "node",
    name: "documentMention",
    group: "inline",
    inline: true,
    atom: true,
    selectable: false,
    attrs: {
      documentId: dataAttr("data-document-id", ""),
      label: {
        default: "",
        parse: (el) => el.text().replace(/^@/, ""),
        render: () => ({}),
      },
      href: dataAttr("data-href", ""),
    },
    match: [{ tag: "document-mention" }],
    render: (ctx) => ({
      tag: "document-mention",
      attrs: { ...ctx.html, contenteditable: "false" },
      children: [`@${ctx.attrs.label || ctx.attrs.documentId}`],
    }),
  },
  {
    kind: "node",
    name: "mention",
    group: "inline",
    inline: true,
    atom: true,
    selectable: false,
    attrs: { id: hiddenAttr(null), label: hiddenAttr(null) },
    match: [
      {
        tag: "user-mention",
        attrs: (el) => {
          const email = el.attr("email");
          return { id: email, label: el.text().replace("@", "") || email };
        },
      },
    ],
    render: (ctx) => ({
      tag: "user-mention",
      attrs: { email: ctx.attrs.id as string },
      children: [`@${ctx.attrs.label || ctx.attrs.id}`],
    }),
  },
];

export function textOf(node: DocNode | undefined): string {
  if (!node) return "";
  if (typeof node.text === "string") return node.text;
  return (node.content ?? []).map(textOf).join("");
}

export const HTML_BLOCK_TAGS = new Set([
  "address",
  "article",
  "aside",
  "audio",
  "canvas",
  "dd",
  "details",
  "dialog",
  "div",
  "dl",
  "embed",
  "fieldset",
  "figcaption",
  "figure",
  "footer",
  "form",
  "header",
  "hgroup",
  "iframe",
  "main",
  "menu",
  "nav",
  "noscript",
  "object",
  "output",
  "picture",
  "section",
  "svg",
  "template",
  "video",
]);

export const CONTENT_CONTAINER_TAGS = new Set([
  "ul",
  "ol",
  "li",
  "blockquote",
  "table",
  "thead",
  "tbody",
  "tfoot",
  "tr",
  "td",
  "th",
]);

export const IGNORED_TAGS = new Set([
  "head",
  "noscript",
  "object",
  "script",
  "style",
  "title",
]);

export function isHtmlBlockTag(tag: string): boolean {
  return HTML_BLOCK_TAGS.has(tag) || tag.includes("-");
}

export const SPECS: Spec[] = [...MARKS, ...NODES];

const byName = new Map<string, Spec>(SPECS.map((spec) => [spec.name, spec]));

export function specFor(name: string): Spec | undefined {
  return byName.get(name);
}

export function nodeSpec(name: string): NodeSpec | undefined {
  const spec = byName.get(name);
  return spec?.kind === "node" ? spec : undefined;
}

export function markSpec(name: string): MarkSpec | undefined {
  const spec = byName.get(name);
  return spec?.kind === "mark" ? spec : undefined;
}

const groups = new Map<string, string[]>();
for (const spec of SPECS) {
  if (spec.kind !== "node" || !spec.group) continue;
  for (const group of spec.group.split(/\s+/)) {
    const members = groups.get(group) ?? [];
    members.push(spec.name);
    groups.set(group, members);
  }
}

export function groupMembers(name: string): string[] {
  return groups.get(name) ?? [];
}

export function nodesWithAttr(attr: string): string[] {
  return SPECS.filter((spec) => spec.kind === "node" && spec.attrs?.[attr]).map(
    (spec) => spec.name,
  );
}

const markRanks = new Map(MARKS.map((mark, index) => [mark.name, index]));

export function markRank(name: string): number {
  return markRanks.get(name) ?? Number.MAX_SAFE_INTEGER;
}

export interface ResolvedMatcher {
  spec: Spec;
  matcher: Matcher;
}

export const MATCHERS: ResolvedMatcher[] = SPECS.flatMap((spec) =>
  (spec.match ?? []).map((matcher) => ({ spec, matcher })),
).sort((a, b) => (b.matcher.priority ?? 50) - (a.matcher.priority ?? 50));

export const STYLE_MATCHERS: { spec: MarkSpec; style: StyleMatcher }[] = MARKS.flatMap(
  (spec) => (spec.styles ?? []).map((style) => ({ spec, style })),
);

export function attrDefault(attr: AttrSpec): unknown {
  return typeof attr.default === "function"
    ? (attr.default as () => unknown)()
    : attr.default;
}

export function defaultAttrs(spec: Spec): Attrs {
  const attrs: Attrs = {};
  for (const [name, attr] of Object.entries(spec.attrs ?? {})) {
    attrs[name] = attrDefault(attr);
  }
  return attrs;
}

export function matches(matcher: Matcher, el: SpecElement): boolean {
  if (matcher.tag !== el.tag) return false;
  for (const [name, value] of Object.entries(matcher.has ?? {})) {
    const actual = el.attr(name);
    if (actual === null) return false;
    if (value !== true && actual !== value) return false;
  }
  const without = matcher.without;
  if (without) {
    const actual = el.attr(without.attr) ?? "";
    if (without.startsWith && actual.startsWith(without.startsWith)) return false;
    if (without.contains && actual.includes(without.contains)) return false;
  }
  return matcher.guard ? matcher.guard(el) : true;
}

export function selectorFor(matcher: Matcher): string {
  let selector = matcher.tag;
  for (const [name, value] of Object.entries(matcher.has ?? {})) {
    selector += value === true ? `[${name}]` : `[${name}="${value}"]`;
  }
  const without = matcher.without;
  if (without?.startsWith) selector += `:not([${without.attr}^="${without.startsWith}"])`;
  if (without?.contains) selector += `:not([${without.attr}*="${without.contains}"])`;
  return selector;
}

function assertSelfExcluding(): void {
  for (const mark of MARKS) {
    const excludes = mark.excludes;
    const selfExcluding =
      excludes === undefined ||
      excludes === "_" ||
      excludes.split(/\s+/).includes(mark.name);
    if (!selfExcluding) {
      throw new Error(
        `mark "${mark.name}" does not exclude itself: excludes="${excludes}". ` +
          "Overlapping marks need hashed Y attribute keys, which yEncode.ts does not write.",
      );
    }
  }
}

assertSelfExcluding();

export function excludedMarks(name: string): Set<string> {
  const spec = markSpec(name);
  if (!spec) return new Set();
  if (spec.excludes === undefined) return new Set([name]);
  if (spec.excludes === "_") return new Set(MARKS.map((mark) => mark.name));
  return new Set(spec.excludes.split(/\s+/).filter(Boolean));
}

export function addMark(marks: DocMark[], mark: DocMark): DocMark[] {
  for (const existing of marks) {
    if (existing.type === mark.type) return marks;
    if (excludedMarks(existing.type).has(mark.type)) return marks;
  }
  const excluded = excludedMarks(mark.type);
  const next = marks.filter((existing) => !excluded.has(existing.type));
  next.push(mark);
  return next.sort((a, b) => markRank(a.type) - markRank(b.type));
}
