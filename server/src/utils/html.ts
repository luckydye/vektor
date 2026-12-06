import {
  type IAttribute,
  type INode,
  type ITag,
  type IText,
  parse,
  SyntaxKind,
} from "html5parser";

export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function escapeHtmlText(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export type {
  IAttribute as HtmlAttribute,
  INode as HtmlNode,
  ITag as HtmlTagNode,
  IText as HtmlTextNode,
};
export { parse as parseHtml, SyntaxKind };

export const VOID_TAGS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "source",
  "track",
  "wbr",
]);

export const BLOCK_TAGS = new Set([
  "article",
  "aside",
  "blockquote",
  "body",
  "caption",
  "div",
  "dl",
  "dt",
  "dd",
  "figcaption",
  "figure",
  "footer",
  "form",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "header",
  "html",
  "li",
  "main",
  "nav",
  "ol",
  "p",
  "pre",
  "section",
  "table",
  "tbody",
  "td",
  "tfoot",
  "th",
  "thead",
  "tr",
  "ul",
]);

function attrsToString(attrs: IAttribute[] = []): string {
  return attrs
    .map((attr) => {
      if (attr.value === undefined) {
        return attr.name.value;
      }

      const quote = attr.value.quote || '"';
      return `${attr.name.value}=${quote}${attr.value.value}${quote}`;
    })
    .join(" ");
}

export function reconstructNode(node: INode): string {
  if (node.type === SyntaxKind.Text) {
    return (node as IText).value;
  }

  if (node.type !== SyntaxKind.Tag) {
    return "";
  }

  const tag = node as ITag;
  const attrs = tag.attributes?.length ? ` ${attrsToString(tag.attributes)}` : "";
  const name = tag.name.toLowerCase();

  if (VOID_TAGS.has(name)) {
    return `<${tag.name}${attrs}>`;
  }

  const body = (tag.body || []).map((child) => reconstructNode(child)).join("");
  return `<${tag.name}${attrs}>${body}</${tag.name}>`;
}

function hasBlockContent(nodes: INode[]): boolean {
  return nodes.some((node) => {
    if (node.type !== SyntaxKind.Tag) {
      return false;
    }

    const tag = node as ITag;
    return BLOCK_TAGS.has(tag.name.toLowerCase()) || hasBlockContent(tag.body || []);
  });
}

function formatTextNode(node: IText, indent: string): string[] {
  if (node.value.trim().length === 0) {
    return [];
  }

  return node.value
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => `${indent}${line}`);
}

function formatNode(node: INode, depth: number): string[] {
  const indent = "  ".repeat(depth);

  if (node.type === SyntaxKind.Text) {
    return formatTextNode(node as IText, indent);
  }

  if (node.type !== SyntaxKind.Tag) {
    return [];
  }

  const tag = node as ITag;
  const attrs = tag.attributes?.length ? ` ${attrsToString(tag.attributes)}` : "";
  const name = tag.name.toLowerCase();

  if (VOID_TAGS.has(name)) {
    return [`${indent}<${tag.name}${attrs}>`];
  }

  const body = tag.body || [];
  if (!hasBlockContent(body)) {
    return [`${indent}${reconstructNode(tag)}`];
  }

  const childLines = body.flatMap((child) => formatNode(child, depth + 1));

  if (childLines.length === 0) {
    return [`${indent}<${tag.name}${attrs}></${tag.name}>`];
  }

  if (childLines.length === 1 && !childLines[0]?.trim().startsWith("<")) {
    return [`${indent}<${tag.name}${attrs}>${childLines[0].trim()}</${tag.name}>`];
  }

  return [`${indent}<${tag.name}${attrs}>`, ...childLines, `${indent}</${tag.name}>`];
}

export function prettyPrintHtml(html: string): string {
  const trimmed = html.trim();
  if (!trimmed) {
    return "";
  }

  const ast = parse(trimmed);
  const lines = ast.flatMap((node) => formatNode(node, 0));
  return lines.join("\n");
}

const NAMED_ENTITIES: Record<string, string> = {
  nbsp: " ",
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  "#39": "'",
};

function decodedCodePoint(value: string, radix: number, original: string): string {
  const codePoint = Number.parseInt(value, radix);
  return Number.isSafeInteger(codePoint) && codePoint <= 0x10ffff
    ? String.fromCodePoint(codePoint)
    : original;
}

export function decodeHtmlEntities(value: string): string {
  return value.replace(
    /&(?:#x([\da-f]+);?|#(\d+);?|(nbsp|amp|lt|gt|quot|apos);)/gi,
    (match, hex: string | undefined, decimal: string | undefined, name?: string) => {
      if (hex !== undefined) return decodedCodePoint(hex, 16, match);
      if (decimal !== undefined) return decodedCodePoint(decimal, 10, match);
      return NAMED_ENTITIES[name?.toLowerCase() ?? ""] ?? match;
    },
  );
}

const NON_TEXT_TAGS = new Set(["script", "style", "svg", "math", "head", "template"]);

function plainTextNodes(nodes: INode[], out: string[]): void {
  for (const node of nodes) {
    if (node.type === SyntaxKind.Text) {
      out.push(decodeHtmlEntities((node as IText).value));
      continue;
    }

    if (node.type !== SyntaxKind.Tag) continue;

    const tag = node as ITag;
    const name = tag.name.toLowerCase();
    if (name.startsWith("!") || NON_TEXT_TAGS.has(name)) continue;

    if (name === "br") {
      out.push("\n");
      continue;
    }

    const block = BLOCK_TAGS.has(name);
    if (block) out.push("\n");
    if (name === "li") out.push("• ");
    plainTextNodes(tag.body ?? [], out);
    if (block) out.push("\n");
  }
}

export function htmlToPlainText(html: string): string {
  const out: string[] = [];
  plainTextNodes(parse(html), out);
  return out
    .join("")
    .replace(/[^\S\n]+/g, " ")
    .replace(/ ?\n[\s\n]*/g, "\n")
    .trim();
}

interface SanitizePolicy {
  readonly drop: ReadonlySet<string>;
  keeps(tag: string): boolean;
  keepsAttribute(tag: string, attribute: string): boolean;
  readonly localUrlsOnly?: boolean;
  readonly sanitizesHtmlBlocks?: boolean;
  readonly hardensLinks?: "all" | "newTab";
  readonly numericSizesOnly?: boolean;
}

const ATTRIBUTE_NAME_PATTERN = /^[a-z_:][a-z\d_:.-]*$/;

const DANGEROUS_ATTRIBUTES = new Set([
  "action",
  "background",
  "classid",
  "codebase",
  "data",
  "dynsrc",
  "formaction",
  "http-equiv",
  "is",
  "lowsrc",
  "ping",
  "srcdoc",
  "srcset",
]);

const URL_ATTRIBUTES = new Set([
  "cite",
  "href",
  "longdesc",
  "manifest",
  "poster",
  "profile",
  "src",
  "xlink:href",
]);

const MEDIA_URL_ATTRIBUTES = new Set(["poster", "src", "xlink:href"]);

const MEDIA_TAGS = new Set([
  "audio",
  "image",
  "img",
  "input",
  "source",
  "track",
  "video",
]);

const SAFE_LINK_PROTOCOLS = new Set(["http:", "https:", "mailto:", "tel:"]);
const SAFE_MEDIA_PROTOCOLS = new Set(["http:", "https:", "blob:"]);

const INLINE_IMAGE_DATA_URL =
  /^data:image\/(?:apng|avif|bmp|gif|jpeg|jpg|png|webp|x-icon)[;,]/i;

const INLINE_SVG_IMAGE_DATA_URL = /^data:image\/svg\+xml[;,]/i;

const RESOURCE_LOADING_CSS = /url\(|image-set\(|expression\(|javascript:|@import|\\/i;

function isSanitizableAttributeName(name: string): boolean {
  if (!ATTRIBUTE_NAME_PATTERN.test(name)) return false;
  if (name.startsWith("on")) return false;
  return !DANGEROUS_ATTRIBUTES.has(name);
}

function normalizeUrlWhitespace(value: string): string {
  const stripped = value.replaceAll("\t", "").replaceAll("\n", "").replaceAll("\r", "");
  let start = 0;
  let end = stripped.length;
  while (start < end && stripped.charCodeAt(start) <= 0x20) start++;
  while (end > start && stripped.charCodeAt(end - 1) <= 0x20) end--;
  return stripped.slice(start, end);
}

export function isSafeUrlValue(
  value: string,
  options: { localOnly?: boolean; media?: boolean } = {},
): boolean {
  const decoded = normalizeUrlWhitespace(
    decodeHtmlEntities(normalizeUrlWhitespace(value)),
  );
  if (!decoded) return true;
  if (options.media && INLINE_IMAGE_DATA_URL.test(decoded)) return true;
  if (options.localOnly) return decoded.startsWith("#");

  const schemeRegion = decoded.split(/[/?#]/, 1)[0] ?? "";
  if (schemeRegion.includes("&")) return false;
  if (!schemeRegion.includes(":")) return true;

  let protocol: string;
  try {
    protocol = new URL(decoded).protocol;
  } catch {
    return false;
  }

  return (options.media ? SAFE_MEDIA_PROTOCOLS : SAFE_LINK_PROTOCOLS).has(protocol);
}

function splitStyleDeclarations(value: string): string[] {
  const declarations: string[] = [];
  let start = 0;
  let quote: string | null = null;

  for (let index = 0; index < value.length; index++) {
    const character = value[index];
    if (quote) {
      if (character === quote) quote = null;
    } else if (character === '"' || character === "'") {
      quote = character;
    } else if (character === ";") {
      declarations.push(value.slice(start, index));
      start = index + 1;
    }
  }

  declarations.push(value.slice(start));
  return declarations;
}

function isResourceLoadingDeclaration(declaration: string): boolean {
  return RESOURCE_LOADING_CSS.test(declaration) || declaration.includes("&");
}

function sanitizedStyleValue(value: string): string | null {
  const declarations = splitStyleDeclarations(decodeHtmlEntities(value));
  if (!declarations.some(isResourceLoadingDeclaration)) {
    return value;
  }

  const safe = declarations.filter(
    (declaration) => declaration.trim() && !isResourceLoadingDeclaration(declaration),
  );
  return safe.length ? `${safe.join(";")};` : null;
}

function escapeSanitizedText(value: string): string {
  return value.replaceAll("<", "&lt;");
}

function escapeSanitizedAttributeValue(value: string): string {
  return value.replaceAll('"', "&quot;").replaceAll("<", "&lt;");
}

const PREVIEW_DROP_TAGS = new Set([
  "base",
  "canvas",
  "embed",
  "form",
  "iframe",
  "input",
  "link",
  "math",
  "meta",
  "object",
  "option",
  "script",
  "select",
  "style",
  "svg",
  "textarea",
]);

const PREVIEW_TAGS = new Set([
  "a",
  "article",
  "blockquote",
  "br",
  "caption",
  "code",
  "colgroup",
  "dd",
  "del",
  "details",
  "div",
  "dl",
  "dt",
  "em",
  "figcaption",
  "figure",
  "footer",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "header",
  "hr",
  "img",
  "li",
  "mark",
  "ol",
  "p",
  "pre",
  "s",
  "section",
  "small",
  "span",
  "strong",
  "sub",
  "summary",
  "sup",
  "table",
  "tbody",
  "td",
  "tfoot",
  "th",
  "thead",
  "tr",
  "u",
  "ul",
  "wbr",
]);

const GLOBAL_ATTRIBUTES = new Set(["class", "title"]);
const LINK_ATTRIBUTES = new Set(["href"]);
const IMAGE_ATTRIBUTES = new Set(["alt", "height", "src", "width"]);
const TABLE_CELL_ATTRIBUTES = new Set(["colspan", "rowspan"]);
const SIZE_ATTRIBUTES = new Set(["colspan", "height", "rowspan", "width"]);

const PREVIEW_POLICY: SanitizePolicy = {
  drop: PREVIEW_DROP_TAGS,
  hardensLinks: "all",
  numericSizesOnly: true,
  keeps: (tag) => PREVIEW_TAGS.has(tag),
  keepsAttribute: (tag, attribute) => {
    if (GLOBAL_ATTRIBUTES.has(attribute)) return true;
    if (tag === "a" && LINK_ATTRIBUTES.has(attribute)) return true;
    if (tag === "img" && IMAGE_ATTRIBUTES.has(attribute)) return true;
    return (tag === "td" || tag === "th") && TABLE_CELL_ATTRIBUTES.has(attribute);
  },
};

const MESSAGE_TAGS = new Set([
  ...PREVIEW_TAGS,
  "document-mention",
  "input",
  "user-mention",
]);

const MESSAGE_DROP_TAGS = new Set(
  [...PREVIEW_DROP_TAGS].filter((tag) => tag !== "input"),
);

const CHECKBOX_ATTRIBUTES = new Set(["checked", "disabled", "type"]);
const MENTION_ATTRIBUTES = new Set(["data-document-id", "data-href", "email"]);

const MESSAGE_POLICY: SanitizePolicy = {
  drop: MESSAGE_DROP_TAGS,
  hardensLinks: "all",
  numericSizesOnly: true,
  keeps: (tag) => MESSAGE_TAGS.has(tag),
  keepsAttribute: (tag, attribute) => {
    if (GLOBAL_ATTRIBUTES.has(attribute)) return true;
    if (tag === "a" && (LINK_ATTRIBUTES.has(attribute) || attribute === "target"))
      return true;
    if (tag === "img" && IMAGE_ATTRIBUTES.has(attribute)) return true;
    if (tag === "input" && CHECKBOX_ATTRIBUTES.has(attribute)) return true;
    if (tag.endsWith("-mention") && MENTION_ATTRIBUTES.has(attribute)) return true;
    return (tag === "td" || tag === "th") && TABLE_CELL_ATTRIBUTES.has(attribute);
  },
};

const DOCUMENT_DROP_TAGS = new Set([
  "base",
  "embed",
  "form",
  "frame",
  "frameset",
  "head",
  "iframe",
  "link",
  "listing",
  "math",
  "meta",
  "noembed",
  "noframes",
  "noscript",
  "object",
  "plaintext",
  "script",
  "style",
  "template",
  "textarea",
  "title",
  "xmp",
]);

const DOCUMENT_TAGS = new Set([
  "a",
  "abbr",
  "address",
  "article",
  "aside",
  "audio",
  "b",
  "bdi",
  "bdo",
  "blockquote",
  "br",
  "button",
  "canvas",
  "caption",
  "cite",
  "code",
  "col",
  "colgroup",
  "data",
  "dd",
  "del",
  "details",
  "dfn",
  "dialog",
  "div",
  "dl",
  "dt",
  "em",
  "fieldset",
  "figcaption",
  "figure",
  "footer",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "header",
  "hgroup",
  "hr",
  "i",
  "img",
  "input",
  "ins",
  "kbd",
  "label",
  "legend",
  "li",
  "main",
  "mark",
  "menu",
  "meter",
  "nav",
  "ol",
  "optgroup",
  "option",
  "output",
  "p",
  "picture",
  "pre",
  "progress",
  "q",
  "rp",
  "rt",
  "ruby",
  "s",
  "samp",
  "section",
  "select",
  "small",
  "source",
  "span",
  "strong",
  "sub",
  "summary",
  "sup",
  "svg",
  "table",
  "tbody",
  "td",
  "tfoot",
  "th",
  "thead",
  "time",
  "tr",
  "track",
  "u",
  "ul",
  "var",
  "video",
  "wbr",
]);

function isCustomElementTag(tag: string): boolean {
  return tag.includes("-");
}

const DOCUMENT_POLICY: SanitizePolicy = {
  drop: DOCUMENT_DROP_TAGS,
  sanitizesHtmlBlocks: true,
  hardensLinks: "newTab",
  keeps: (tag) => DOCUMENT_TAGS.has(tag) || isCustomElementTag(tag),
  keepsAttribute: () => true,
};

const SVG_DROP_TAGS = new Set([
  "animate",
  "animatemotion",
  "animatetransform",
  "discard",
  "foreignobject",
  "handler",
  "script",
  "set",
  "style",
]);

const SVG_TAGS = new Set([
  "circle",
  "clippath",
  "defs",
  "desc",
  "ellipse",
  "feblend",
  "fecolormatrix",
  "fecomponenttransfer",
  "fecomposite",
  "feconvolvematrix",
  "fediffuselighting",
  "fedisplacementmap",
  "fedistantlight",
  "fedropshadow",
  "feflood",
  "fefunca",
  "fefuncb",
  "fefuncg",
  "fefuncr",
  "fegaussianblur",
  "femerge",
  "femergenode",
  "femorphology",
  "feoffset",
  "fepointlight",
  "fespecularlighting",
  "fespotlight",
  "fetile",
  "feturbulence",
  "filter",
  "g",
  "image",
  "line",
  "lineargradient",
  "marker",
  "mask",
  "metadata",
  "path",
  "pattern",
  "polygon",
  "polyline",
  "radialgradient",
  "rect",
  "stop",
  "svg",
  "switch",
  "symbol",
  "text",
  "textpath",
  "title",
  "tspan",
  "use",
  "view",
]);

const SVG_POLICY: SanitizePolicy = {
  drop: SVG_DROP_TAGS,
  localUrlsOnly: true,
  keeps: (tag) => SVG_TAGS.has(tag),
  keepsAttribute: () => true,
};

const MAX_HTML_BLOCK_DEPTH = 4;

const MAX_ELEMENT_DEPTH = 256;

function attributeName(attribute: IAttribute): string {
  return attribute.name.value.toLowerCase();
}

function sanitizedAttributes(
  tag: ITag,
  name: string,
  policy: SanitizePolicy,
  skip?: (attribute: string) => boolean,
): string {
  const attrs: string[] = [];
  let keptHref = false;
  let keptRel = false;
  let keptTarget = false;

  for (const attribute of tag.attributes ?? []) {
    const attributeKey = attributeName(attribute);
    if (skip?.(attributeKey)) continue;
    if (!isSanitizableAttributeName(attributeKey)) continue;
    if (!policy.keepsAttribute(name, attributeKey)) continue;

    if (attribute.value === undefined) {
      attrs.push(attributeKey);
      continue;
    }

    let value = attribute.value.value;

    if (URL_ATTRIBUTES.has(attributeKey)) {
      if (
        !isSafeUrlValue(value, {
          localOnly: policy.localUrlsOnly,
          media: MEDIA_URL_ATTRIBUTES.has(attributeKey) || MEDIA_TAGS.has(name),
        })
      ) {
        continue;
      }
    } else if (attributeKey === "style") {
      const style = sanitizedStyleValue(value);
      if (style === null) continue;
      value = style;
    } else if (
      policy.numericSizesOnly &&
      SIZE_ATTRIBUTES.has(attributeKey) &&
      !/^\d{1,4}$/u.test(value)
    ) {
      continue;
    }

    if (attributeKey === "href") keptHref = true;
    if (attributeKey === "rel") keptRel = true;
    if (attributeKey === "target") keptTarget = true;
    attrs.push(`${attributeKey}="${escapeSanitizedAttributeValue(value)}"`);
  }

  if (
    name === "a" &&
    keptHref &&
    !keptRel &&
    (policy.hardensLinks === "all" || (policy.hardensLinks === "newTab" && keptTarget))
  ) {
    attrs.push('rel="noopener noreferrer"');
  }

  return attrs.length ? ` ${attrs.join(" ")}` : "";
}

function sanitizeHtmlBlock(
  tag: ITag,
  policy: SanitizePolicy,
  blockDepth: number,
  depth: number,
): string {
  const attrs = sanitizedAttributes(
    tag,
    "vektor-block",
    policy,
    (attribute) => attribute === "data-props",
  );

  const payload = tag.attributes?.find(
    (attribute) => attributeName(attribute) === "data-props",
  );
  if (!payload) return `<vektor-block${attrs}></vektor-block>`;

  let source = "";
  try {
    const props = JSON.parse(decodeURIComponent(payload.value?.value ?? ""));
    if (typeof props?.html === "string") source = props.html;
  } catch {}

  const sanitized =
    blockDepth >= MAX_HTML_BLOCK_DEPTH
      ? ""
      : sanitizeNodes(parse(source), policy, blockDepth + 1, depth);

  return `<vektor-block${attrs} data-props="${encodeURIComponent(JSON.stringify({ html: sanitized }))}"></vektor-block>`;
}

function isHtmlBlock(tag: ITag): boolean {
  const type = tag.attributes?.find(
    (attribute) => attributeName(attribute) === "data-block",
  );
  return (type?.value?.value ?? "html") === "html";
}

function sanitizeNodes(
  nodes: INode[],
  policy: SanitizePolicy,
  blockDepth: number,
  depth: number,
): string {
  let out = "";
  for (const node of nodes) out += sanitizeNode(node, policy, blockDepth, depth);
  return out;
}

function sanitizeNode(
  node: INode,
  policy: SanitizePolicy,
  blockDepth: number,
  depth: number,
): string {
  if (node.type === SyntaxKind.Text) {
    return escapeSanitizedText((node as IText).value);
  }

  if (node.type !== SyntaxKind.Tag) return "";
  if (depth >= MAX_ELEMENT_DEPTH) return "";

  const tag = node as ITag;
  const name = tag.name.toLowerCase();

  if (name.startsWith("!")) return "";

  if (policy.drop.has(name)) return "";

  const scoped = name === "svg" ? SVG_POLICY : policy;

  if (!scoped.keeps(name))
    return sanitizeNodes(tag.body ?? [], scoped, blockDepth, depth);

  if (name === "vektor-block" && scoped.sanitizesHtmlBlocks && isHtmlBlock(tag)) {
    return sanitizeHtmlBlock(tag, scoped, blockDepth, depth);
  }

  const attrs = sanitizedAttributes(tag, name, scoped);
  if (VOID_TAGS.has(name)) return `<${name}${attrs}>`;
  const body = sanitizeNodes(tag.body ?? [], scoped, blockDepth, depth + 1);
  return `<${name}${attrs}>${body}</${name}>`;
}

export function sanitizeDocumentHtml(html: string): string {
  if (!html.trim()) return "";
  return sanitizeNodes(parse(html), DOCUMENT_POLICY, 0, 0);
}

export function isSafeImageUrl(value: string): boolean {
  return isSafeUrlValue(value, { media: true });
}

export function isSafeUploadedImageUrl(value: string): boolean {
  const normalized = normalizeUrlWhitespace(value);
  if (!normalized) return true;
  if (INLINE_SVG_IMAGE_DATA_URL.test(normalized)) return true;

  const isImageLocation =
    normalized.startsWith("//") ||
    normalized.startsWith("./") ||
    normalized.startsWith("../") ||
    normalized.startsWith("/") ||
    /^(?:https?|blob):/i.test(normalized) ||
    INLINE_IMAGE_DATA_URL.test(normalized);

  return isImageLocation && isSafeImageUrl(normalized);
}

export function sanitizeMessageHtml(html: string): string {
  if (!html.trim()) return "";
  return sanitizeNodes(parse(html), MESSAGE_POLICY, 0, 0);
}

export function sanitizeVektorDocumentPreviewHtml(html: string): string {
  if (!html.trim()) return "";
  return sanitizeNodes(parse(html), PREVIEW_POLICY, 0, 0);
}

export function sanitizeSvgMarkup(svg: string): string {
  if (!svg.trim()) return "";

  let out = "";
  for (const node of parse(svg)) {
    if (node.type !== SyntaxKind.Tag) continue;
    if ((node as ITag).name.toLowerCase() !== "svg") continue;
    out += sanitizeNode(node, SVG_POLICY, 0, 0);
  }
  return out;
}
