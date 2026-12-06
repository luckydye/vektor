import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { htmlToDoc } from "#documents/schema/parse.ts";
import { docToHtml } from "#documents/schema/render.ts";
import { createBunPlatform } from "#platform/bun/index.ts";
import { type HtmlNode, type HtmlTagNode, parseHtml, SyntaxKind } from "#utils/html.ts";
import { slugify } from "#utils/slug.ts";
import {
  cleanHtml,
  decodeEntities,
  type Element,
  emoticon,
  escapeAttr,
  escapeText,
  lozenge,
  mention,
  type Rule,
  unknownEntities,
} from "./lib/html-clean.ts";
import {
  assertSlugAvailable,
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
  exportDir: string;
  out: string;
  name: string;
  slug: string;
  owner: string;
  uploads: string;
  maxAttachmentBytes: number;
  confluenceUrl: string;
  limit: number;
  dropRoot: boolean;
  comments: boolean;
}

function parseOptions(argv: string[]): Options {
  const positional: string[] = [];
  const flags = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    if (arg.startsWith("--no-")) flags.set(arg.slice(2), "");
    else if (arg.startsWith("--")) flags.set(arg.slice(2), argv[++i] ?? "");
    else positional.push(arg);
  }

  const exportDir = positional[0];
  if (!exportDir) {
    throw new Error(
      "Usage: bun run scripts/confluence-html-to-space.ts <export-dir> " +
        "[--name <space name>] [--slug <space slug>] [--out <file.db>] " +
        "[--owner <user id>] [--uploads <dir>] [--max-attachment-mb <n>] " +
        "[--confluence-url <origin>] [--limit <n>] [--no-comments] [--drop-root]",
    );
  }

  return {
    exportDir: resolve(exportDir),
    name: flags.get("name") ?? "",
    slug: flags.get("slug") ?? "",
    out: flags.get("out") ?? "",
    owner: flags.get("owner") || "local",
    uploads: resolve(flags.get("uploads") || "./data/uploads"),
    maxAttachmentBytes: Number(flags.get("max-attachment-mb") ?? 100) * 1024 * 1024,
    confluenceUrl: (flags.get("confluence-url") ?? "").replace(/\/+$/, ""),
    limit: Number(flags.get("limit") ?? 0),
    dropRoot: flags.has("drop-root"),
    comments: !flags.has("no-comments"),
  };
}

interface Attachment {
  href: string;
  filename: string;
}

interface Comment {
  author: string;
  posted: string;
  body: HtmlNode[];
}

interface Page extends SourcePage {
  file: string;
  id: string;
  body: HtmlNode[];
  attachments: Attachment[];
  comments: Comment[];
}

function findTag(
  nodes: HtmlNode[],
  match: (tag: HtmlTagNode) => boolean,
): HtmlTagNode | null {
  for (const node of nodes) {
    if (node.type !== SyntaxKind.Tag) continue;
    const tag = node as HtmlTagNode;
    if (match(tag)) return tag;
    const found = findTag(tag.body ?? [], match);
    if (found) return found;
  }
  return null;
}

function findTags(
  nodes: HtmlNode[],
  match: (tag: HtmlTagNode) => boolean,
  out: HtmlTagNode[] = [],
): HtmlTagNode[] {
  for (const node of nodes) {
    if (node.type !== SyntaxKind.Tag) continue;
    const tag = node as HtmlTagNode;
    if (match(tag)) out.push(tag);
    findTags(tag.body ?? [], match, out);
  }
  return out;
}

function attr(tag: HtmlTagNode, name: string): string | null {
  const found = tag.attributes?.find((entry) => entry.name.value.toLowerCase() === name);
  return found ? decodeEntities(found.value?.value ?? "") : null;
}

function hasClass(tag: HtmlTagNode, name: string): boolean {
  return (attr(tag, "class") ?? "").split(/\s+/).includes(name);
}

function textOf(nodes: HtmlNode[]): string {
  return nodes
    .map((node) => {
      if (node.type === SyntaxKind.Text) return decodeEntities(node.value);
      const tag = node as HtmlTagNode;
      return tag.name.toLowerCase() === "br" ? " " : textOf(tag.body ?? []);
    })
    .join("");
}

const byId = (name: string) => (tag: HtmlTagNode) => attr(tag, "id") === name;

function parseDate(value: string): Date | null {
  const match = /([A-Z][a-z]{2})\s+(\d{1,2}),\s+(\d{4})/.exec(value);
  if (!match) return null;
  const months = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ");
  const month = months.indexOf(match[1] as string);
  if (month < 0) return null;
  return new Date(Date.UTC(Number(match[3]), month, Number(match[2]), 12));
}

interface SpaceDetails {
  key: string;
  name: string;
  tree: Map<string, string[]>;
  roots: string[];
  titles: Map<string, string>;
}

function readIndex(dir: string): SpaceDetails {
  const html = readFileSync(join(dir, "index.html"), "utf8");
  const root = parseHtml(html);

  const details = new Map<string, string>();
  for (const row of findTags(root, (tag) => tag.name.toLowerCase() === "tr")) {
    const cells = (row.body ?? []).filter(
      (node) => node.type === SyntaxKind.Tag,
    ) as HtmlTagNode[];
    if (cells.length === 2) {
      details.set(
        textOf(cells[0]?.body ?? []).trim(),
        textOf(cells[1]?.body ?? []).trim(),
      );
    }
  }

  const tree = new Map<string, string[]>();
  const titles = new Map<string, string>();
  const roots: string[] = [];

  const walk = (list: HtmlTagNode, into: string[]): void => {
    for (const node of list.body ?? []) {
      if (node.type !== SyntaxKind.Tag) continue;
      const item = node as HtmlTagNode;
      if (item.name.toLowerCase() !== "li") continue;

      const link = findTag(item.body ?? [], (tag) => tag.name.toLowerCase() === "a");
      const href = link ? attr(link, "href") : null;
      if (!link || !href) continue;

      const file = decodeURIComponent(href);
      titles.set(file, textOf(link.body ?? []).trim());
      into.push(file);

      const children: string[] = [];
      for (const child of item.body ?? []) {
        if (
          child.type === SyntaxKind.Tag &&
          (child as HtmlTagNode).name.toLowerCase() === "ul"
        ) {
          walk(child as HtmlTagNode, children);
        }
      }
      tree.set(file, children);
    }
  };

  const list = findTag(root, (tag) => tag.name.toLowerCase() === "ul");
  if (!list) throw new Error("index.html holds no page list");
  walk(list, roots);

  const name = details.get("Name") ?? "";
  const key = details.get("Key") ?? "";
  if (!name || !key) throw new Error("index.html holds no space name or key");
  return { key, name, tree, roots, titles };
}

function readPage(dir: string, file: string, spaceName: string): Page {
  const html = readFileSync(join(dir, file), "utf8");
  const root = parseHtml(html);

  const titleTag = findTag(root, byId("title-text"));
  if (!titleTag) throw new Error(`${file}: no #title-text`);
  const title = textOf(titleTag.body ?? [])
    .trim()
    .replace(
      new RegExp(`^${spaceName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*:\\s*`),
      "",
    )
    .trim();

  const main = findTag(root, byId("main-content"));
  if (!main) throw new Error(`${file}: no #main-content`);

  const metadata = findTag(root, (tag) => hasClass(tag, "page-metadata"));
  const stamp = metadata ? parseDate(textOf(metadata.body ?? [])) : null;
  if (!stamp) throw new Error(`${file}: no readable date in .page-metadata`);

  const attachments: Attachment[] = [];
  const comments: Comment[] = [];
  for (const section of findTags(root, (tag) => hasClass(tag, "pageSection"))) {
    const header = findTag(section.body ?? [], (tag) =>
      hasClass(tag, "pageSectionTitle"),
    );
    const kind = header ? textOf(header.body ?? []).trim() : "";
    if (kind === "Attachments:") {
      for (const link of findTags(
        section.body ?? [],
        (tag) => tag.name.toLowerCase() === "a",
      )) {
        const href = attr(link, "href");
        if (href?.startsWith("attachments/")) {
          attachments.push({ href, filename: textOf(link.body ?? []).trim() });
        }
      }
    }
    if (kind === "Comments:") {
      for (const row of findTags(
        section.body ?? [],
        (tag) => tag.name.toLowerCase() === "tr",
      )) {
        const body = findTag(row.body ?? [], (tag) => tag.name.toLowerCase() === "font");
        if (!body) continue;
        const byline = findTags(row.body ?? [], (tag) => hasClass(tag, "smallfont"))
          .map((tag) => textOf(tag.body ?? []).trim())
          .find((text) => text.startsWith("Posted by"));
        const match = /Posted by (\S+) at (.+)$/.exec(byline ?? "");
        comments.push({
          author: match?.[1] ?? "",
          posted: match?.[2]?.trim() ?? "",
          body: body.body ?? [],
        });
      }
    }
  }

  const id = /_?(\d+)\.html$/.exec(file)?.[1];
  if (!id) throw new Error(`${file}: no page id in the file name`);

  return {
    key: file,
    file,
    id,
    path: [],
    title: title || file,
    createdAt: stamp,
    updatedAt: stamp,
    body: main.body ?? [],
    attachments,
    comments,
  };
}

interface Links {
  attachment(href: string): string | null;
  page(href: string): string | null;
  inlineImage(data: string): string | null;
}

const COLUMN_COUNTS: Record<string, number> = {
  single: 1,
  "two-equal": 2,
  "two-left-sidebar": 2,
  "two-right-sidebar": 2,
  "three-equal": 3,
  "three-with-sidebars": 3,
};

const LIVE_MACROS = [
  "childpages-macro",
  "plugin-contributors",
  "plugin_pagetree",
  "toc-macro",
  "client-side-toc-macro",
];

function confluenceRule(links: Links, report: Report, url: string): Rule {
  return (el: Element): ReturnType<Rule> => {
    const { tag, classes } = el;

    if (LIVE_MACROS.some((name) => classes.has(name))) {
      report.drop(`macro:${LIVE_MACROS.find((name) => classes.has(name))}`);
      return "drop";
    }

    if (tag === "img") {
      const src = el.attr("src") ?? "";
      const glyph = emoticon(src, el.attr("alt") ?? "");
      if (glyph) return { inline: glyph };
      if (/^images\/icons\//.test(src) || /placeholder-|view-file-macro/.test(src)) {
        return "drop";
      }
      if (src.startsWith("plugins/servlet/")) {
        report.drop("plugin emoji");
        return { inline: escapeText(el.attr("alt") ?? "") };
      }
      if (src.startsWith("rest/documentConversion/")) {
        report.drop("thumbnail");
        return "drop";
      }
      const inline = /^data:(?:data:)?image\/[\w.+-]+;base64,(.+)$/s.exec(src);
      if (inline) {
        const stored = links.inlineImage(inline[1] as string);
        if (stored) return { tag: "img", attrs: { src: stored } };
      }
      if (src.startsWith("data:")) {
        report.drop("inline data: image");
        return "drop";
      }
      const uploaded = links.attachment(src);
      if (uploaded) return { tag: "img", attrs: { src: uploaded } };
      if (/^https?:\/\//.test(src)) return null;
      report.unresolvedAttachments.add(src);
      return "drop";
    }

    if (tag === "a") {
      const href = el.attr("href") ?? "";
      if (classes.has("confluence-embedded-file")) {
        const filename =
          el.attr("data-linked-resource-default-alias") || el.text().trim() || "file";
        const uploaded = links.attachment(href);
        if (uploaded) {
          return {
            block: `<file-attachment src="${escapeAttr(uploaded)}" filename="${escapeAttr(filename)}"></file-attachment>`,
          };
        }
        report.unresolvedAttachments.add(href);
        return "drop";
      }

      const profile = /(?:^|\/)display\/~([^/?#]+)/.exec(href);
      if (profile) return { inline: mention(decodeURIComponent(profile[1] as string)) };

      const uploaded = links.attachment(href);
      if (uploaded) return { tag: "a", attrs: { href: uploaded } };

      const page = links.page(href);
      if (page) return { tag: "a", attrs: { href: page } };

      if (/\.html(?:[?#]|$)/.test(href) && !/^https?:/.test(href)) {
        report.unresolvedPages.add(href);
        return url
          ? {
              tag: "a",
              attrs: {
                href: `${url}/pages/viewpage.action?pageId=${/(\d+)\.html/.exec(href)?.[1] ?? ""}`,
              },
            }
          : "unwrap";
      }
      if (!href || href.startsWith("#")) return "unwrap";
      return null;
    }

    if (tag === "span") {
      if (classes.has("status-macro")) return { inline: lozenge(classes, el.text()) };
      if (classes.has("companion-edit-button-placeholder")) return "drop";
      if (classes.has("confluence-embedded-file-wrapper")) return "unwrap";
      if (classes.has("placeholder-inline-tasks")) return "unwrap";
      if (classes.has("aui-icon")) return "drop";
      return null;
    }

    if (tag === "iframe") {
      const src = el.attr("src");
      return src
        ? { block: `<p><a href="${escapeAttr(src)}">${escapeText(src)}</a></p>` }
        : "drop";
    }

    if (tag === "time") {
      const date = el.attr("datetime");
      return date
        ? { inline: `<date-picker data-date="${escapeAttr(date)}"></date-picker>` }
        : "unwrap";
    }

    if (tag === "ul" && classes.has("inline-task-list")) {
      return { tag: "ul", attrs: { "data-type": "taskList" } };
    }
    if (tag === "li" && el.attr("data-inline-task-id")) {
      return {
        tag: "li",
        attrs: {
          "data-type": "taskItem",
          "data-checked": String(classes.has("checked")),
        },
      };
    }

    if (tag === "pre") {
      const brush = /brush:\s*([\w+#-]+)/.exec(
        el.attr("data-syntaxhighlighter-params") ?? "",
      );
      return brush
        ? { tag: "pre", attrs: { "data-language": brush[1] as string } }
        : null;
    }

    if (tag === "div") {
      const layout = [...classes].find((name) => name in COLUMN_COUNTS);
      if (classes.has("columnLayout") && layout) {
        const cells = el.childElements().filter((child) => child.classes.has("cell"));
        const columns = COLUMN_COUNTS[layout] as number;
        if (columns < 2 || cells.length < 2) {
          report.flatten("columnLayout");
          return "unwrap";
        }
        const items = cells
          .map((cell) => `<div data-type="column-item">${cell.inner()}</div>`)
          .join("");
        return {
          block: `<div data-type="column-layout" data-columns="${cells.length}">${items}</div>`,
        };
      }
      if (classes.has("confluence-information-macro")) {
        const kind = [...classes]
          .map((name) => /^confluence-information-macro-(\w+)$/.exec(name)?.[1])
          .find((name) => name && name !== "body");
        const label = kind
          ? `<p><strong>${escapeText(kind[0].toUpperCase() + kind.slice(1))}</strong></p>`
          : "";
        return { block: `<blockquote>${label}${el.inner()}</blockquote>` };
      }
      if (classes.has("aui-message"))
        return { block: `<blockquote>${el.inner()}</blockquote>` };
      if (classes.has("expand-control")) {
        const label = el
          .text()
          .replace(/^\s*(Click here to )?expand\s*/i, "")
          .trim();
        return label ? { block: `<p><strong>${escapeText(label)}</strong></p>` } : "drop";
      }
      return "unwrap";
    }

    return null;
  };
}

function commentsSection(page: Page, rule: Rule): string {
  if (page.comments.length === 0) return "";
  const parts = [`<h2>Kommentare</h2>`];
  for (const comment of page.comments) {
    const byline = [comment.author, comment.posted].filter(Boolean).join(" · ");
    const body = cleanHtml(
      comment.body.map((node) => reserialize(node)).join(""),
      rule,
    ).html;
    parts.push(
      `<blockquote><p><strong>${escapeText(byline)}</strong></p>${body}</blockquote>`,
    );
  }
  return parts.join("");
}

function reserialize(node: HtmlNode): string {
  if (node.type === SyntaxKind.Text) return node.value;
  const tag = node as HtmlTagNode;
  const name = tag.name;
  const attrs = (tag.attributes ?? [])
    .map((entry) =>
      entry.value === undefined
        ? entry.name.value
        : `${entry.name.value}="${entry.value.value.replaceAll('"', "&quot;")}"`,
    )
    .join(" ");
  const open = `<${name}${attrs ? ` ${attrs}` : ""}>`;
  if (!tag.body) return open;
  return `${open}${tag.body.map(reserialize).join("")}</${name}>`;
}

async function main(): Promise<void> {
  const platform = createBunPlatform();
  const options = parseOptions(process.argv.slice(2));
  const report = new Report();

  const details = readIndex(options.exportDir);
  const name = options.name || details.name;
  const slug = slugify(options.slug || transliterate(details.key));
  if (!slug) throw new Error("Space slug must contain at least one letter or number");
  const out = resolve(options.out || `./${slug}.db`);
  if (existsSync(out)) throw new Error(`Output database already exists: ${out}`);
  assertSlugAvailable(slug);

  console.log(`Reading ${options.exportDir} (${name}, key ${details.key})`);

  const files = readdirSync(options.exportDir)
    .filter((file) => file.endsWith(".html") && file !== "index.html")
    .sort();
  const indexed = new Set(details.tree.keys());
  for (const file of files) {
    if (!indexed.has(file)) report.residue.push(`${file}: not listed in index.html`);
  }

  const wanted = options.limit ? files.slice(0, options.limit) : files;
  const pages = new Map<string, Page>();
  for (const file of wanted)
    pages.set(file, readPage(options.exportDir, file, details.name));

  const assign = (file: string, prefix: string[]): void => {
    const page = pages.get(file);
    const path = page ? [...prefix, page.id] : prefix;
    if (page) page.path = path;
    for (const child of details.tree.get(file) ?? []) assign(child, path);
  };
  for (const root of details.roots) assign(root, []);
  for (const page of pages.values()) {
    if (page.path.length === 0) page.path = [page.id];
  }

  const plan: SpacePlan<Page> = planSpace([...pages.values()], slug, report);
  const uploadsRoot = join(options.uploads, plan.spaceId);
  const uploads = new UploadStore(uploadsRoot, plan.spaceId, options.maxAttachmentBytes);

  const uploaded = new Map<string, string>();
  const byFilename = new Map<string, string>();

  const names = new Map<string, string>();
  for (const page of pages.values()) {
    for (const attachment of page.attachments)
      names.set(attachment.href, attachment.filename);
  }

  const attachmentsDir = join(options.exportDir, "attachments");
  if (existsSync(attachmentsDir)) {
    for (const container of readdirSync(attachmentsDir)) {
      const dir = join(attachmentsDir, container);
      if (!statSync(dir).isDirectory()) continue;
      for (const entry of readdirSync(dir)) {
        const href = `attachments/${container}/${entry}`;
        const filename = names.get(href) ?? entry;
        const url = uploads.add(readFileSync(join(dir, entry)), filename);
        if (!url) continue;
        uploaded.set(href, url);
        byFilename.set(`${container}/${filename}`, url);
      }
    }
  }
  console.log(`Parsed ${pages.size} pages, uploaded ${uploads.size} attachments`);

  const links: Links = {
    attachment: (href) => {
      const clean = decodeURIComponent(href.split(/[?#]/)[0] ?? "");
      const direct = uploaded.get(clean.replace(/^\.?\//, ""));
      if (direct) return direct;
      const download = /(?:^|\/)download\/attachments\/(\d+)\/(.+)$/.exec(clean);
      if (download) return byFilename.get(`${download[1]}/${download[2]}`) ?? null;
      return null;
    },
    page: (href) => {
      const clean = decodeURIComponent(href.split(/[?#]/)[0] ?? "");
      const target = plan.byPath.get(pathOf(clean));
      return target ? plan.docPath(target.slug) : null;
    },
    inlineImage: (data) => {
      const bytes = Buffer.from(data, "base64");
      return bytes.byteLength > 0 ? uploads.add(bytes, "inline-image.png") : null;
    },
  };

  const pathByFile = new Map<string, string>();
  for (const entry of plan.entries) {
    pathByFile.set(entry.page.file, pathKey(entry.page.path));
  }
  function pathOf(file: string): string {
    return pathByFile.get(basename(file)) ?? "";
  }

  const rule = confluenceRule(links, report, options.confluenceUrl);
  const unwrapped = new Map<string, number>();
  const bodies = new Map<string, string>();
  let commented = 0;

  for (const entry of plan.entries) {
    const page = entry.page;
    const source = page.body.map(reserialize).join("");
    const cleaned = cleanHtml(source, rule);
    for (const [name, count] of cleaned.unwrapped) {
      unwrapped.set(name, (unwrapped.get(name) ?? 0) + count);
    }
    let html = cleaned.html;
    if (options.comments && page.comments.length > 0) {
      html += commentsSection(page, rule);
      commented++;
    }
    const body = docToHtml(htmlToDoc(html || "<p></p>"));
    if (docToHtml(htmlToDoc(body)) !== body) {
      throw new Error(`${page.file}: content is not stable under normalization`);
    }
    validate(page.file, body, report);
    bodies.set(entry.id, body);
  }

  for (const [name, count] of unwrapped) report.flatten(`<${name}>`, count);
  for (const [name, count] of unknownEntities) report.drop(`&${name};`, count);
  if (commented) console.log(`Appended comment threads on ${commented} pages`);

  const result = await writeSpace(
    platform,
    plan,
    bodies,
    uploads,
    { out, name, owner: options.owner, dropWrapper: options.dropRoot },
    report,
  );
  printSummary(
    plan,
    result,
    uploads,
    { out, name, owner: options.owner, uploadsRoot },
    report,
  );
  if (uploadsRoot !== join(resolve("./data/uploads"), plan.spaceId)) {
    console.log(`  mv ${uploadsRoot} data/uploads/${plan.spaceId}`);
  }
}

function validate(file: string, html: string, report: Report): void {
  for (const [pattern, what] of [
    [/(?:src|href)="(?!https?:|mailto:|tel:|\/)[^"]*\.html/, "a link into the export"],
    [/(?:src|href)="attachments\//, "a local attachment path"],
    [/(?:src|href)="images\/icons\//, "an export icon"],
    [/<html-block/, "markup the schema has no node for"],
  ] as [RegExp, string][]) {
    if (pattern.test(html)) report.residue.push(`${file}: ${what}`);
  }
}

await main();
