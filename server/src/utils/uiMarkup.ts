export type UiPropValue =
  | string
  | number
  | boolean
  | null
  | UiPropValue[]
  | { [key: string]: UiPropValue };

export interface UiElementNode {
  type: "element";
  tag: string;
  props: Record<string, UiPropValue>;
  children: UiNode[];
}

export interface UiTextNode {
  type: "text";
  value: string;
}

export type UiNode = UiElementNode | UiTextNode;

export type MessageSegment =
  | { type: "markdown"; content: string }
  | { type: "ui"; content: string };

export const ALLOWED_UI_TAGS = new Set([
  "Card",
  "Row",
  "Stack",
  "Grid",
  "Divider",
  "Stat",
  "Text",
  "Badge",
  "Progress",
  "Sparkline",
  "Image",
  "Gallery",
  "List",
  "Item",
]);

/** Only allow http(s) and relative app paths for UI image/link URLs. */
export function isSafeUiUrl(url: unknown): url is string {
  if (typeof url !== "string") return false;
  const trimmed = url.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) return true;
  return /^https?:\/\//i.test(trimmed);
}

/**
 * Splits a markdown message into alternating markdown and fenced ```ui blocks.
 * An unclosed ```ui fence at the end of a streaming message is still emitted as a UI segment
 * so components render live as the bot writes them.
 */
export function splitMessageSegments(source: string): MessageSegment[] {
  const segments: MessageSegment[] = [];
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  let mdBuf: string[] = [];
  let uiBuf: string[] = [];
  let inUi = false;
  let inOtherFence = false;

  const flushMd = () => {
    const text = mdBuf.join("\n");
    if (text.trim()) segments.push({ type: "markdown", content: text });
    mdBuf = [];
  };

  const flushUi = () => {
    const text = uiBuf.join("\n").trim();
    if (text) segments.push({ type: "ui", content: text });
    uiBuf = [];
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (inUi) {
      if (/^```+\s*$/.test(trimmed)) {
        flushUi();
        inUi = false;
      } else {
        uiBuf.push(line);
      }
      continue;
    }

    if (inOtherFence) {
      mdBuf.push(line);
      if (/^```+\s*$/.test(trimmed)) {
        inOtherFence = false;
      }
      continue;
    }

    if (/^```+\s*ui\s*$/i.test(trimmed)) {
      flushMd();
      inUi = true;
      continue;
    }

    if (/^```+/.test(trimmed)) {
      inOtherFence = true;
      mdBuf.push(line);
      continue;
    }

    mdBuf.push(line);
  }

  if (inUi) flushUi();
  else flushMd();

  return segments;
}

/**
 * Safe recursive-descent parser for JSX-like UI markup.
 * Never evaluates JavaScript: only parses allowlisted PascalCase tags, literal prop values
 * (strings, numbers, booleans, null, and nested literal arrays/objects), and text/element children.
 * Tolerant of incomplete input while streaming.
 */
export function parseUiMarkup(
  source: string,
  extraTags?: ReadonlySet<string>,
): UiNode[] {
  let pos = 0;
  const len = source.length;

  const skipWs = () => {
    while (pos < len && /\s/.test(source[pos]!)) pos++;
  };

  const readIdent = (): string => {
    const start = pos;
    while (pos < len && /[A-Za-z0-9_-]/.test(source[pos]!)) pos++;
    return source.slice(start, pos);
  };

  const readQuoted = (quote: string): string => {
    pos++; // skip opening quote
    let out = "";
    while (pos < len && source[pos] !== quote) {
      if (source[pos] === "\\" && pos + 1 < len) {
        const next = source[pos + 1]!;
        if (next === "n") out += "\n";
        else if (next === "t") out += "\t";
        else out += next;
        pos += 2;
      } else {
        out += source[pos++];
      }
    }
    if (pos < len && source[pos] === quote) pos++;
    return out;
  };

  const parseLiteralValue = (): UiPropValue => {
    skipWs();
    if (pos >= len) return null;
    const ch = source[pos]!;
    if (ch === '"' || ch === "'") return readQuoted(ch);
    if (ch === "[") {
      pos++;
      const arr: UiPropValue[] = [];
      skipWs();
      while (pos < len && source[pos] !== "]") {
        arr.push(parseLiteralValue());
        skipWs();
        if (source[pos] === ",") {
          pos++;
          skipWs();
        } else {
          break;
        }
      }
      if (source[pos] === "]") pos++;
      return arr;
    }
    if (ch === "{") {
      pos++;
      const obj: Record<string, UiPropValue> = {};
      skipWs();
      while (pos < len && source[pos] !== "}") {
        const key =
          source[pos] === '"' || source[pos] === "'"
            ? readQuoted(source[pos]!)
            : readIdent();
        skipWs();
        if (!key) break;
        if (source[pos] === ":") {
          pos++;
          obj[key] = parseLiteralValue();
        } else {
          obj[key] = true;
        }
        skipWs();
        if (source[pos] === ",") {
          pos++;
          skipWs();
        } else {
          break;
        }
      }
      if (source[pos] === "}") pos++;
      return obj;
    }
    if (source.startsWith("true", pos) && !/[A-Za-z0-9_]/.test(source[pos + 4] ?? "")) {
      pos += 4;
      return true;
    }
    if (source.startsWith("false", pos) && !/[A-Za-z0-9_]/.test(source[pos + 5] ?? "")) {
      pos += 5;
      return false;
    }
    if (source.startsWith("null", pos) && !/[A-Za-z0-9_]/.test(source[pos + 4] ?? "")) {
      pos += 4;
      return null;
    }
    const numMatch = source.slice(pos).match(/^-?\d+(?:\.\d+)?/);
    if (numMatch) {
      pos += numMatch[0].length;
      return Number(numMatch[0]);
    }
    // Unrecognized expression token: consume until delimiter so parser never stalls.
    const start = pos;
    while (pos < len && !/[\s,}\]]/.test(source[pos]!)) pos++;
    return source.slice(start, pos);
  };

  const parseBracedProp = (): UiPropValue => {
    pos++; // skip '{'
    const val = parseLiteralValue();
    skipWs();
    // Skip any remaining tokens up to matching '}'
    let depth = 1;
    while (pos < len && depth > 0) {
      const ch = source[pos]!;
      if (ch === '"' || ch === "'") {
        readQuoted(ch);
      } else if (ch === "{") {
        depth++;
        pos++;
      } else if (ch === "}") {
        depth--;
        pos++;
      } else {
        pos++;
      }
    }
    return val;
  };

  const parseProps = (): Record<string, UiPropValue> => {
    const props: Record<string, UiPropValue> = {};
    while (pos < len) {
      skipWs();
      if (pos >= len || source[pos] === ">" || source.startsWith("/>", pos)) break;
      const name = readIdent();
      if (!name) {
        pos++;
        continue;
      }
      skipWs();
      if (source[pos] === "=") {
        pos++;
        skipWs();
        const ch = source[pos];
        if (ch === '"' || ch === "'") {
          props[name] = readQuoted(ch);
        } else if (ch === "{") {
          props[name] = parseBracedProp();
        } else {
          props[name] = readIdent();
        }
      } else {
        props[name] = true;
      }
    }
    return props;
  };

  const parseChildren = (closingTag: string | null): UiNode[] => {
    const nodes: UiNode[] = [];
    while (pos < len) {
      if (source[pos] === "<") {
        // Closing tag
        if (source.startsWith("</", pos)) {
          const save = pos;
          pos += 2;
          skipWs();
          const closeName = readIdent();
          while (pos < len && source[pos] !== ">") pos++;
          if (source[pos] === ">") pos++;
          if (closingTag && closeName === closingTag) return nodes;
          if (!closingTag) continue;
          // Mismatched closing tag: restore only if it closes an ancestor; otherwise ignore.
          pos = save;
          return nodes;
        }
        // HTML comment <!-- ... -->
        if (source.startsWith("<!--", pos)) {
          const end = source.indexOf("-->", pos + 4);
          pos = end === -1 ? len : end + 3;
          continue;
        }
        // Opening tag
        const save = pos;
        pos++;
        const tag = readIdent();
        if (!tag || !/^[A-Z]/.test(tag)) {
          // Not a component tag; treat '<' as text.
          pos = save + 1;
          appendText(nodes, "<");
          continue;
        }
        const props = parseProps();
        skipWs();
        let selfClosing = false;
        if (source.startsWith("/>", pos)) {
          selfClosing = true;
          pos += 2;
        } else if (source[pos] === ">") {
          pos++;
        } else {
          // Incomplete tag at end of stream
          selfClosing = true;
        }
        const children = selfClosing ? [] : parseChildren(tag);
        if (ALLOWED_UI_TAGS.has(tag) || extraTags?.has(tag)) {
          nodes.push({ type: "element", tag, props, children });
        } else {
          // Unknown tag: unwrap its children safely.
          nodes.push(...children);
        }
      } else {
        const nextTag = source.indexOf("<", pos);
        const raw = nextTag === -1 ? source.slice(pos) : source.slice(pos, nextTag);
        pos = nextTag === -1 ? len : nextTag;
        appendText(nodes, raw);
      }
    }
    return nodes;
  };

  return parseChildren(null);
}

function appendText(nodes: UiNode[], raw: string) {
  const collapsed = raw.replace(/\s+/g, " ");
  if (!collapsed.trim()) return;
  const last = nodes[nodes.length - 1];
  if (last && last.type === "text") {
    last.value += collapsed;
  } else {
    nodes.push({ type: "text", value: collapsed.trim() });
  }
}
