import { diffArrays } from "diff";

function tokenizeHtml(html: string): string[] {
  const tokens: string[] = [];
  const chunkPattern = /<!--[\s\S]*?-->|<(?:[^>"']|"[^"]*"|'[^']*')*>|[^<]+/g;
  let chunk: RegExpExecArray | null = chunkPattern.exec(html);

  while (chunk !== null) {
    const value = chunk[0];

    if (value.startsWith("<")) {
      tokens.push(value);
    } else {
      const words = value.match(/\s*\S+|\s+/g);
      if (words) tokens.push(...words);
    }

    chunk = chunkPattern.exec(html);
  }

  return tokens;
}

function isTag(token: string): boolean {
  return token.startsWith("<");
}

const VOID_MEDIA_TAGS = new Set(["img", "hr"]);

function tagInfo(token: string): { name: string; closing: boolean } | null {
  const match = token.match(/^<(\/?)([a-zA-Z][a-zA-Z0-9-]*)/);
  if (!match) return null;
  return { name: match[2].toLowerCase(), closing: match[1] === "/" };
}

function isVoidMediaTag(token: string): boolean {
  const tag = tagInfo(token);
  return tag !== null && !tag.closing && VOID_MEDIA_TAGS.has(tag.name);
}

function tokensMatch(left: string, right: string): boolean {
  if (left === right) return true;

  const leftTag = tagInfo(left);
  const rightTag = tagInfo(right);
  if (!leftTag || !rightTag) return false;
  if (leftTag.closing || rightTag.closing) return false;
  if (VOID_MEDIA_TAGS.has(leftTag.name) || VOID_MEDIA_TAGS.has(rightTag.name)) {
    return false;
  }

  return leftTag.name === rightTag.name;
}

function wrapText(text: string, tag: "ins" | "del", className: string): string {
  const lead = text.match(/^\s+/)?.[0] ?? "";
  const trail = text.match(/\s+$/)?.[0] ?? "";
  const core = text.slice(lead.length, text.length - trail.length);
  if (!core) return text;
  return `${lead}<${tag} class="${className}">${core}</${tag}>${trail}`;
}

function renderChange(
  tokens: string[],
  tag: "ins" | "del",
  textClass: string,
  mediaClass: string,
): string {
  let out = "";
  let buffer = "";

  const flush = () => {
    if (buffer) {
      out += wrapText(buffer, tag, textClass);
      buffer = "";
    }
  };

  for (const token of tokens) {
    if (!isTag(token)) {
      buffer += token;
      continue;
    }

    flush();
    if (isVoidMediaTag(token)) {
      out += `<${tag} class="${mediaClass}">${token}</${tag}>`;
    } else {
      out += token;
    }
  }

  flush();
  return out;
}

export function inlineHtmlDiff(baseHtml: string, revisionHtml: string): string {
  const changes = diffArrays(tokenizeHtml(baseHtml), tokenizeHtml(revisionHtml), {
    comparator: tokensMatch,
  });

  let out = "";
  for (const change of changes) {
    if (change.added) {
      out += renderChange(change.value, "ins", "diff-ins", "diff-ins-media");
    } else if (change.removed) {
      out += renderChange(change.value, "del", "diff-del", "diff-del-media");
    } else {
      out += change.value.join("");
    }
  }

  return out;
}
