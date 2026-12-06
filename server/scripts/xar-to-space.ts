import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { unzipSync } from "fflate";
import { htmlToDoc } from "#documents/schema/parse.ts";
import { docToHtml } from "#documents/schema/render.ts";
import { createBunPlatform } from "#platform/bun/index.ts";
import { decodeHtmlEntities, escapeHtml } from "#utils/html.ts";
import { slugify } from "#utils/slug.ts";
import {
  assertSlugAvailable,
  newSpaceId,
  pathKey,
  planSpace,
  printSummary,
  Report,
  type SourcePage,
  type SpacePlan,
  transliterate,
  writeSpace,
} from "./lib/space-writer.ts";
import { UploadStore } from "./lib/uploads.ts";

interface Options {
  xarPath: string;
  out: string;
  name: string;
  slug: string;
  owner: string;
  uploads: string;
  maxAttachmentBytes: number;
}

function parseOptions(argv: string[]): Options {
  const positional: string[] = [];
  const flags = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--")) flags.set(arg.slice(2), argv[++i] ?? "");
    else positional.push(arg);
  }

  const xarPath = positional[0];
  if (!xarPath) {
    throw new Error(
      "Usage: bun run scripts/xar-to-space.ts <export.xar|extracted-dir> " +
        "[--name <space name>] [--slug <space slug>] [--out <file.db>] " +
        "[--owner <user id>] [--uploads <dir>] [--max-attachment-mb <n>]",
    );
  }

  const fallbackName = xarPath.replace(/^.*\//, "").replace(/\.xar$/i, "");
  const name = flags.get("name") || fallbackName;
  const slug = slugify(flags.get("slug") || transliterate(name));
  if (!slug) throw new Error("Space slug must contain at least one letter or number");

  return {
    xarPath,
    name,
    slug,
    out: flags.get("out") || `./${slug}.db`,
    owner: flags.get("owner") || "local",
    uploads: flags.get("uploads") || "./data/uploads",
    maxAttachmentBytes: Number(flags.get("max-attachment-mb") ?? 100) * 1024 * 1024,
  };
}

function isPageEntry(name: string): boolean {
  return (
    name.endsWith(".xml") &&
    name !== "package.xml" &&
    !name.endsWith("WebPreferences.xml")
  );
}

function* readPageEntries(source: string): Generator<string> {
  if (statSync(source).isDirectory()) {
    for (const name of readdirSync(source).sort()) {
      if (isPageEntry(name)) yield readFileSync(join(source, name), "utf8");
    }
    return;
  }

  const archive = new Uint8Array(readFileSync(source));
  const names: string[] = [];
  unzipSync(archive, {
    filter: (entry) => {
      if (isPageEntry(entry.name)) names.push(entry.name);
      return false;
    },
  });

  for (const name of names) {
    const [entry] = Object.values(unzipSync(archive, { filter: (e) => e.name === name }));
    if (entry) yield new TextDecoder().decode(entry);
  }
}

interface Attachment {
  filename: string;
  content: string;
}

interface Page extends SourcePage {
  ref: string;
  content: string;
  attachments: Attachment[];
}

function tagValue(xml: string, tag: string): string | null {
  const match = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(xml);
  return match ? decodeHtmlEntities(match[1]) : null;
}

function epochDate(value: string | null, fallback: Date): Date {
  const millis = Number(value);
  return Number.isFinite(millis) && millis > 0 ? new Date(millis) : fallback;
}

function parsePage(xml: string): Page | null {
  const web = tagValue(xml, "web");
  const name = tagValue(xml, "name");
  if (!web || !name) return null;

  const attachments: Attachment[] = [];
  for (const match of xml.matchAll(/<attachment>([\s\S]*?)<\/attachment>/g)) {
    const filename = tagValue(match[1], "filename");
    const content = /<content>([\s\S]*?)<\/content>/.exec(match[1])?.[1];
    if (filename && content) attachments.push({ filename, content });
  }

  const createdAt = epochDate(tagValue(xml, "creationDate"), new Date());
  const ref = `${web}.${name}`;
  return {
    ref,
    key: ref,
    path: referencePath(ref),
    title: (tagValue(xml, "title") ?? "").replace(/\$\{?[\w.()]+\}?/g, "").trim(),
    content: tagValue(xml, "content") ?? "",
    createdAt,
    updatedAt: epochDate(tagValue(xml, "date"), createdAt),
    attachments,
  };
}

function referencePath(ref: string): string[] {
  const segments = splitReference(ref);
  if (segments.length > 1 && segments.at(-1) === "WebHome") segments.pop();
  return segments;
}

function splitReference(ref: string): string[] {
  const segments: string[] = [];
  let current = "";
  for (let i = 0; i < ref.length; i++) {
    if (ref[i] === "\\" && i + 1 < ref.length) {
      current += ref[++i];
    } else if (ref[i] === ".") {
      segments.push(current);
      current = "";
    } else {
      current += ref[i];
    }
  }
  segments.push(current);
  return segments;
}

const STATUS_COLOURS: Record<string, [string, string]> = {
  green: ["#dcfce7", "#166534"],
  yellow: ["#fef9c3", "#854d0e"],
  red: ["#fee2e2", "#991b1b"],
  blue: ["#dbeafe", "#1e40af"],
  grey: ["#e5e7eb", "#374151"],
};

interface LinkResolver {
  attachment(target: string): string | null;
  page(ref: string): string | null;
}

const INLINE_MARK = "\u0000";
const LITERAL_MARK = "\u0001";
const BLOCK_MARK = "\u0002";
const CELL_MARK = "\u0003";
const TASK_MARK = "\u0004";

const IS_BLOCK_HOLD = new RegExp(`^${BLOCK_MARK}\\d+${BLOCK_MARK}$`);

class Held {
  private readonly inlines: string[] = [];
  private readonly blocks: string[] = [];
  private readonly literals: string[] = [];

  inline(html: string): string {
    return `${INLINE_MARK}${this.inlines.push(html) - 1}${INLINE_MARK}`;
  }

  block(html: string): string {
    return `${BLOCK_MARK}${this.blocks.push(html) - 1}${BLOCK_MARK}`;
  }

  literal(char: string): string {
    return `${LITERAL_MARK}${this.literals.push(char) - 1}${LITERAL_MARK}`;
  }

  restore(html: string): string {
    let out = html;
    for (let pass = 0; pass < 10; pass++) {
      const before = out;
      out = out
        .replace(
          new RegExp(`${INLINE_MARK}(\\d+)${INLINE_MARK}`, "g"),
          (_, i) => this.inlines[i],
        )
        .replace(
          new RegExp(`${BLOCK_MARK}(\\d+)${BLOCK_MARK}`, "g"),
          (_, i) => this.blocks[i],
        )
        .replace(new RegExp(`${LITERAL_MARK}(\\d+)${LITERAL_MARK}`, "g"), (_, i) =>
          escapeHtml(this.literals[i]),
        );
      if (out === before) return out;
    }
    return out;
  }
}

function blocksFromInline(html: string): string {
  return html
    .split(new RegExp(`(${BLOCK_MARK}\\d+${BLOCK_MARK})`))
    .filter((part) => part && part !== "<br>")
    .map((part) => (IS_BLOCK_HOLD.test(part) ? part : paragraphs(part)))
    .join("");
}

function paragraphs(html: string): string {
  if (!html.includes(TASK_MARK)) return `<p>${html}</p>`;

  const out: string[] = [];
  let tasks: string[] = [];
  const flush = () => {
    if (tasks.length) out.push(`<ul data-type="taskList">${tasks.join("")}</ul>`);
    tasks = [];
  };

  for (const segment of html.split("<br>")) {
    const parts = segment.split(new RegExp(`${TASK_MARK}([01])${TASK_MARK}`));
    const text = parts[0].trim();
    if (text) {
      flush();
      out.push(`<p>${text}</p>`);
    }
    for (let index = 1; index < parts.length; index += 2) {
      const done = parts[index] === "1";
      tasks.push(
        `<li data-type="taskItem" data-checked="${done}">` +
          `<p>${parts[index + 1].trim()}</p></li>`,
      );
    }
  }

  flush();
  return out.join("");
}

function xwikiToHtml(source: string, links: LinkResolver, report: Report): string {
  const held = new Held();
  let text = source.replace(/\r\n?/g, "\n");

  text = text.replace(/\{\{\{([\s\S]*?)\}\}\}/g, (_, body) =>
    held.block(`<pre><code>${escapeHtml(body)}</code></pre>`),
  );
  text = text.replace(
    /\{\{code([^}]*)\}\}([\s\S]*?)\{\{\/code\}\}/g,
    (_, params, body) => {
      const language = /language\s*=\s*"([^"]*)"/.exec(params)?.[1];
      const attrs = language ? ` class="language-${escapeHtml(language)}"` : "";
      return held.block(
        `<pre><code${attrs}>${escapeHtml(String(body).trim())}</code></pre>`,
      );
    },
  );
  text = text.replace(/\{\{html[^}]*\}\}([\s\S]*?)\{\{\/html\}\}/g, (_, body) =>
    held.block(String(body)),
  );

  text = text.replace(
    /\{\{(velocity|groovy|python|toc|children|include)[^}]*\}\}[\s\S]*?\{\{\/\1\}\}/g,
    (_, name: string) => {
      report.drop(name);
      return "";
    },
  );
  text = text.replace(
    /\{\{mention[^}]*reference="([^"]*)"[^}]*\/\}\}/g,
    (_, reference: string) => held.inline(mention(reference)),
  );
  text = text.replace(/(\{\{status[^}]*\/\}\})(?=\{\{status)/g, "$1 ");
  text = text.replace(/\{\{status([^}]*)\/\}\}/g, (_, params: string) =>
    held.inline(status(params)),
  );
  text = text.replace(/\{\{view-file([^}]*)\/\}\}/g, (_, params: string) => {
    const filename = /att--filename="([^"]*)"/.exec(params)?.[1];
    const src = filename ? links.attachment(filename) : null;
    if (!src) {
      report.drop("view-file");
      return "";
    }
    return held.block(
      `<file-attachment src="${escapeHtml(src)}" filename="${escapeHtml(filename ?? "file")}"></file-attachment>`,
    );
  });
  text = text.replace(/\{\{embed([^}]*)\/\}\}/g, (_, params: string) => {
    const url = /url="([^"]*)"/.exec(params)?.[1];
    if (!url) {
      report.drop("embed");
      return "";
    }
    return held.inline(`<a href="${escapeHtml(url)}">${escapeHtml(url)}</a>`);
  });
  text = text.replace(
    /\{\{task([^}]*)\}\}([\s\S]*?)\{\{\/task\}\}/g,
    (_, params: string, body: string) => {
      const done = /status="(Done|Completed)"/i.test(params);
      return `\n${TASK_MARK}${done ? "1" : "0"}${TASK_MARK}${body.trim().replace(/\s*\n+\s*/g, " ")}\n`;
    },
  );
  text = text.replace(
    /\{\{iframe([^}]*)\}\}[\s\S]*?\{\{\/iframe\}\}/g,
    (_, params: string) => {
      const url = /url="([^"]*)"/.exec(params)?.[1];
      if (!url) {
        report.drop("iframe");
        return "";
      }
      const name = /name="([^"]*)"/.exec(params)?.[1] || url;
      return held.inline(`<a href="${escapeHtml(url)}">${escapeHtml(name)}</a>`);
    },
  );
  text = text.replace(/\{\{date([^}]*)\/\}\}/g, (_, params: string) => {
    const value = /value="([^"]*)"/.exec(params)?.[1];
    if (!value) {
      report.drop("date");
      return "";
    }
    return escapeHtml(value);
  });
  text = text.replace(/\{\{([\w-]+)[^}]*\/\}\}/g, (_, name: string) => {
    report.drop(name);
    return "";
  });
  text = text.replace(
    /\{\{(\/?)([\w-]+)([^}]*)\}\}/g,
    (_, closing: string, name: string, params: string) => {
      if (closing) return "";
      report.flatten(name);
      const title = /title="([^"]*)"/.exec(params)?.[1];
      return title ? `**${title}**\n` : "";
    },
  );

  text = text.replace(/~([\s\S])/g, (_, char) => held.literal(char));
  text = joinTableRows(text);
  text = extractCellAttrs(text);
  text = text.replace(
    /\(%(.*?)%\)([^\n]*?)\(%%\)/g,
    (match, params: string, body: string) => {
      const style = colourStyle(params);
      if (!style) return match;
      return `${held.inline(`<span style="${style}">`)}${body}${held.inline("</span>")}`;
    },
  );
  text = text.replace(/\(%.*?%\)/gs, "");
  text = text.replace(/\(\(\(|\)\)\)/g, "");
  text = text.replace(/\[\[([\s\S]+?)\]\]/g, (_, inner) => link(inner, links, held));
  text = text.replace(/(^|\s)image:(\S+)/g, (match, lead, name) => {
    const src = imageSource(name, links);
    return src ? `${lead}${held.block(image(src, ""))}` : match;
  });

  return held.restore(renderBlocks(text.split("\n")));
}

const TASK_LINE = new RegExp(`^${TASK_MARK}([01])${TASK_MARK}(.*)$`);

const TABLE_ROW = /^(?:\(%.*?%\))?\|/;

function colourStyle(params: string): string {
  const declarations: string[] = [];
  for (const property of ["color", "background-color"]) {
    const pattern = new RegExp(
      `(?:^|[;"'\\s])${property}\\s*:\\s*(#[0-9a-fA-F]{3,8}|rgba?\\([\\d\\s,.%]+\\))`,
    );
    const value = pattern.exec(params)?.[1];
    if (value) declarations.push(`${property}: ${value}`);
  }
  return declarations.join("; ");
}

function extractCellAttrs(text: string): string {
  return text
    .split("\n")
    .map((line) =>
      TABLE_ROW.test(line)
        ? line.replace(/\|(=?)\(%(.*?)%\)/g, (_, header: string, params: string) => {
            const attrs: string[] = [];
            const width = /width\s*:\s*(\d+)/.exec(params)?.[1];
            if (width) attrs.push(`colwidth="${width}"`);
            for (const span of ["colspan", "rowspan"]) {
              const value = new RegExp(`${span}="(\\d+)"`).exec(params)?.[1];
              if (value) attrs.push(`${span}="${value}"`);
            }
            const colour = header ? "" : colourStyle(params);
            if (colour) attrs.push(`style="${colour}"`);
            return `|${header}${attrs.length ? `${CELL_MARK}${attrs.join(" ")}${CELL_MARK}` : ""}`;
          })
        : line,
    )
    .join("\n");
}

function groupDepth(line: string): number {
  return (line.match(/\(\(\(/g) ?? []).length - (line.match(/\)\)\)/g) ?? []).length;
}

const BLOCK_START = /^(?:={1,6}\s|-{4,}$|\*+\s|1+\.\s|[;:>]|\(\(\(|\)\)\))/;

function isCellContinuation(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return false;
  if (TABLE_ROW.test(line) || BLOCK_START.test(trimmed)) return false;
  if (IS_BLOCK_HOLD.test(trimmed) || trimmed.startsWith(TASK_MARK)) return false;
  return true;
}

function joinTableRows(text: string): string {
  const lines = text.split("\n");
  const out: string[] = [];

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    if (!TABLE_ROW.test(line)) {
      out.push(line);
      continue;
    }

    let row = line;
    let depth = groupDepth(line);
    while (index + 1 < lines.length) {
      const next = lines[index + 1];
      if (depth === 0 && !isCellContinuation(next)) break;
      index++;
      depth = Math.max(0, depth + groupDepth(next));
      const content = next.replace(/\(\(\(|\)\)\)/g, "").trim();
      if (!content) continue;
      row += content.startsWith("|") ? content : `\\\\${content}`;
    }
    out.push(row);
  }

  return out.join("\n");
}

function link(inner: string, links: LinkResolver, held: Held): string {
  const [reference] = inner.split("||");
  const separator = reference.indexOf(">>");
  const label = separator >= 0 ? reference.slice(0, separator).trim() : "";
  const target = (separator >= 0 ? reference.slice(separator + 2) : reference).trim();

  if (target.startsWith("image:")) {
    const src = imageSource(target.slice("image:".length), links);
    return src ? held.block(image(src, label)) : escapeHtml(label);
  }

  const href = hrefFor(target, links);
  const text = escapeHtml(label || target.replace(/^\w+:/, ""));
  return held.inline(href ? `<a href="${escapeHtml(href)}">${text}</a>` : text);
}

function status(params: string): string {
  const title = /title="([^"]*)"/.exec(params)?.[1] ?? "";
  const colour = (/colour="([^"]*)"/.exec(params)?.[1] ?? "grey").toLowerCase();
  const [background, foreground] = STATUS_COLOURS[colour] ?? STATUS_COLOURS.grey;
  const label = escapeHtml(title || colour);
  return `<span style="background-color: ${background}; color: ${foreground}">${label}</span>`;
}

function mention(reference: string): string {
  const user = splitReference(reference).at(-1) ?? "";
  if (!user.includes("@")) return escapeHtml(`@${user}`);
  const label = user.slice(0, user.indexOf("@"));
  return `<user-mention email="${escapeHtml(user)}">@${escapeHtml(label)}</user-mention>`;
}

function image(src: string, alt: string): string {
  return `<img src="${escapeHtml(src)}"${alt ? ` alt="${escapeHtml(alt)}"` : ""}>`;
}

function imageSource(target: string, links: LinkResolver): string | null {
  if (target.startsWith("url:")) return target.slice("url:".length);
  if (/^https?:\/\//.test(target)) return target;
  return links.attachment(target);
}

function hrefFor(target: string, links: LinkResolver): string | null {
  if (target.startsWith("attach:")) return links.attachment(target);
  if (target.startsWith("mailto:") || /^https?:\/\//.test(target)) return target;
  if (target.startsWith("url:")) return target.slice("url:".length);
  if (target.startsWith("#")) return null;
  return links.page(target.replace(/^doc:/, ""));
}

interface ListItem {
  depth: number;
  ordered: boolean;
  html: string;
}

function renderBlocks(lines: string[]): string {
  const out: string[] = [];
  let paragraph: string[] = [];
  let list: ListItem[] = [];
  let rows: string[][] = [];
  let quote: string[] = [];
  let tasks: { done: boolean; html: string }[] = [];

  const flush = () => {
    if (paragraph.length) {
      out.push(blocksFromInline(paragraph.join("<br>")));
      paragraph = [];
    }
    if (list.length) {
      out.push(renderList(list));
      list = [];
    }
    if (rows.length) {
      out.push(renderTable(rows));
      rows = [];
    }
    if (quote.length) {
      out.push(
        `<blockquote>${blocksFromInline(quote.join("<br>")) || "<p></p>"}</blockquote>`,
      );
      quote = [];
    }
    if (tasks.length) {
      const items = tasks
        .map(
          (task) =>
            `<li data-type="taskItem" data-checked="${task.done}">` +
            `${blocksFromInline(task.html) || "<p></p>"}</li>`,
        )
        .join("");
      out.push(`<ul data-type="taskList">${items}</ul>`);
      tasks = [];
    }
  };

  for (const line of lines) {
    const bare = line.trim();
    const trimmed = bare.replace(/^(?:\(\(\()+\s*/, "").replace(/\s*(?:\)\)\))+$/, "");

    if (!trimmed) {
      if (!bare) flush();
      continue;
    }

    const heading = /^(={1,6})\s*(.*?)\s*\1$/.exec(trimmed);
    if (heading) {
      flush();
      const level = heading[1].length;
      const [text, ...blocks] = splitBlockHolds(inline(heading[2]));
      out.push(`<h${level}>${text}</h${level}>`, ...blocks);
      continue;
    }

    if (/^-{4,}$/.test(trimmed)) {
      flush();
      out.push("<hr>");
      continue;
    }

    const item = /^([*]+|1+\.)\s+(.*)$/.exec(trimmed);
    if (item) {
      if (paragraph.length || rows.length || quote.length) flush();
      const ordered = item[1].endsWith(".");
      list.push({
        depth: ordered ? item[1].length - 1 : item[1].length,
        ordered,
        html: inline(item[2]),
      });
      continue;
    }

    if (trimmed.startsWith("|")) {
      if (paragraph.length || list.length || quote.length) flush();
      rows.push(trimmed.slice(1).split("|"));
      continue;
    }

    const task = TASK_LINE.exec(trimmed);
    if (task) {
      if (paragraph.length || list.length || rows.length || quote.length) flush();
      tasks.push({ done: task[1] === "1", html: inline(task[2]) });
      continue;
    }

    const quoted = /^>+\s?(.*)$/.exec(trimmed);
    if (quoted) {
      if (paragraph.length || list.length || rows.length) flush();
      quote.push(inline(quoted[1]));
      continue;
    }

    const term = /^;\s*(.*)$/.exec(trimmed);
    if (term) {
      flush();
      out.push(`<p><strong>${inline(term[1])}</strong></p>`);
      continue;
    }
    const definition = /^:\s*(.*)$/.exec(trimmed);
    if (definition) {
      flush();
      out.push(`<p>${inline(definition[1])}</p>`);
      continue;
    }

    if (IS_BLOCK_HOLD.test(trimmed)) {
      flush();
      out.push(trimmed);
      continue;
    }

    if (list.length || rows.length || quote.length || tasks.length) flush();
    paragraph.push(inline(trimmed));
  }

  flush();
  return out.join("\n");
}

function splitBlockHolds(html: string): string[] {
  const holds: string[] = [];
  const text = html.replace(new RegExp(`${BLOCK_MARK}\\d+${BLOCK_MARK}`, "g"), (hold) => {
    holds.push(hold);
    return "";
  });
  return [text, ...holds];
}

function renderList(items: ListItem[]): string {
  const open: boolean[] = [];
  let html = "";
  const close = () => (html += `</li>${open.pop() ? "</ol>" : "</ul>"}`);

  for (const item of items) {
    while (open.length > item.depth) close();
    if (open.length === item.depth) {
      html += "</li>";
      if (open[open.length - 1] !== item.ordered) {
        html += open.pop() ? "</ol>" : "</ul>";
        html += item.ordered ? "<ol>" : "<ul>";
        open.push(item.ordered);
      }
    }
    while (open.length < item.depth) {
      html += item.ordered ? "<ol>" : "<ul>";
      open.push(item.ordered);
    }
    html += `<li>${blocksFromInline(item.html) || "<p></p>"}`;
  }

  while (open.length) close();
  return html;
}

const CELL_ATTRS = new RegExp(`^${CELL_MARK}(.*?)${CELL_MARK}`);

function renderTable(rows: string[][]): string {
  const body = rows
    .map((cells) => {
      const html = cells
        .map((cell) => {
          const header = cell.startsWith("=");
          const tag = header ? "th" : "td";
          const rest = header ? cell.slice(1) : cell;
          const parsed = CELL_ATTRS.exec(rest);
          const attrs = parsed ? ` ${parsed[1]}` : "";
          const content = blocksFromInline(
            inline(parsed ? rest.slice(parsed[0].length) : rest),
          );
          return `<${tag}${attrs}>${content || "<p></p>"}</${tag}>`;
        })
        .join("");
      return `<tr>${html}</tr>`;
    })
    .join("");
  return `<table><tbody>${body}</tbody></table>`;
}

function inline(text: string): string {
  return escapeHtml(text)
    .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
    .replace(/\/\/(.+?)\/\//g, "<em>$1</em>")
    .replace(/__(.+?)__/g, "<u>$1</u>")
    .replace(/--(.+?)--/g, "<s>$1</s>")
    .replace(/##(.+?)##/g, "<code>$1</code>")
    .replace(/\^\^(.+?)\^\^/g, "<sup>$1</sup>")
    .replace(/,,(.+?),,/g, "<sub>$1</sub>")
    .replace(/\\\\/g, "<br>");
}

const RESIDUE: [RegExp, string][] = [
  [/\{\{\/?[a-zA-Z]/, "macro"],
  [/\(\(\(|\)\)\)/, "group delimiter"],
  [/\[\[[^\]]*>>/, "link"],
  [/(^|[\s>])(image|attach):\S/, "asset reference"],
  [/\(%[^)]*%\)/, "parameter group"],
];

const UNRESTORED_HOLD = new RegExp(
  `[${INLINE_MARK}${LITERAL_MARK}${BLOCK_MARK}${CELL_MARK}${TASK_MARK}]`,
);

function checkConverted(html: string, slug: string, report: Report): void {
  const leftover = UNRESTORED_HOLD.exec(html);
  if (leftover) {
    const at = leftover.index;
    const context = html.slice(Math.max(0, at - 160), at + 160);
    throw new Error(`Unrestored placeholder in "${slug}": ${JSON.stringify(context)}`);
  }
  for (const [pattern, what] of RESIDUE) {
    if (pattern.test(html)) report.residue.push(`${slug}: possible XWiki ${what}`);
  }
}
async function main(): Promise<void> {
  const platform = createBunPlatform();
  const options = parseOptions(process.argv.slice(2));
  const report = new Report();
  const out = resolve(options.out);
  if (existsSync(out)) throw new Error(`Output database already exists: ${out}`);
  assertSlugAvailable(options.slug);

  console.log(`Reading ${options.xarPath}`);

  const pages: Page[] = [];
  const spaceId = newSpaceId();
  const uploadsRoot = join(resolve(options.uploads), spaceId);
  const uploads = new UploadStore(uploadsRoot, spaceId, options.maxAttachmentBytes);
  const attachmentUrls = new Map<string, Map<string, string>>();
  const attachmentsByName = new Map<string, string>();

  for (const xml of readPageEntries(options.xarPath)) {
    const page = parsePage(xml);
    if (!page) continue;

    const forPage = new Map<string, string>();
    for (const attachment of page.attachments) {
      const url = uploads.add(
        Buffer.from(attachment.content, "base64"),
        attachment.filename,
      );
      if (!url) continue;
      forPage.set(attachment.filename, url);
      if (!attachmentsByName.has(attachment.filename)) {
        attachmentsByName.set(attachment.filename, url);
      }
    }
    page.attachments = [];
    attachmentUrls.set(page.ref, forPage);
    pages.push(page);
  }

  console.log(`Parsed ${pages.length} pages, ${uploads.size} attachments`);

  const plan: SpacePlan<Page> = planSpace(pages, options.slug, report, spaceId);

  const bodies = new Map<string, string>();
  for (const { id, slug, page } of plan.byPath.values()) {
    const attachments = attachmentUrls.get(page.ref) ?? new Map<string, string>();
    const resolver: LinkResolver = {
      attachment: (target) => {
        const name = (
          target
            .replace(/^attach:/, "")
            .split("@")
            .pop() ?? ""
        ).trim();
        const url = attachments.get(name) ?? attachmentsByName.get(name);
        if (!url) report.unresolvedAttachments.add(name);
        return url ?? null;
      },
      page: (ref) => {
        const path = referencePath(ref);
        if (path[0] === "") path.shift();
        if (path.length === 0) return null;

        const target =
          plan.byPath.get(pathKey(path)) ??
          plan.byPath.get(pathKey([...page.path, ...path])) ??
          plan.bySuffix.get(pathKey(path.slice(1)));
        if (!target) report.unresolvedPages.add(ref);
        return target ? plan.docPath(target.slug) : null;
      },
    };

    const body = docToHtml(htmlToDoc(xwikiToHtml(page.content, resolver, report)));
    checkConverted(body, slug, report);
    bodies.set(id, body);
  }

  const write = { out, name: options.name, owner: options.owner };
  const result = await writeSpace(platform, plan, bodies, uploads, write, report);
  printSummary(plan, result, uploads, { ...write, uploadsRoot }, report);
  if (uploadsRoot !== join(resolve("./data/uploads"), plan.spaceId)) {
    console.log(`  mv ${uploadsRoot} data/uploads/${plan.spaceId}`);
  }
}

await main();
