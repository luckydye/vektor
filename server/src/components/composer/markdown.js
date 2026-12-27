import { icon } from "./icons.js";
import { escapeHtml, formatBytes } from "./util.js";

const INLINE_TAGS = new Set([
  "BR",
  "B",
  "STRONG",
  "I",
  "EM",
  "CODE",
  "A",
  "SPAN",
  "U",
  "S",
]);

function wrapInline(marker, inner) {
  const trimmed = inner.trim();
  if (!trimmed) return inner;
  const lead = inner.slice(0, inner.indexOf(trimmed));
  const trail = inner.slice(inner.indexOf(trimmed) + trimmed.length);
  return `${lead}${marker}${trimmed}${marker}${trail}`;
}

function inlineToMd(nodes) {
  return nodes
    .map((node) => {
      if (node.nodeType === 3) {
        return node.nodeValue.replaceAll("\u00a0", " ").replaceAll("\u200b", "");
      }
      if (node.nodeType !== 1) return "";

      const tag = node.nodeName;
      if (tag === "BR") return "\n";

      if (node.dataset?.fileId) {
        return `[${node.dataset.label ?? "Attachment"}](file:${node.dataset.fileId})`;
      }

      if (node.dataset?.mentionId) {
        if (node.dataset.kind === "doc") {
          return `[${node.dataset.label}](doc:${node.dataset.mentionId})`;
        }
        return `@${node.dataset.label}`;
      }

      const inner = inlineToMd([...node.childNodes]);
      if (tag === "STRONG" || tag === "B") return wrapInline("**", inner);
      if (tag === "EM" || tag === "I") return wrapInline("*", inner);
      if (tag === "CODE") {
        const trimmed = inner.trim();
        return trimmed ? `\`${trimmed}\`` : "";
      }
      if (tag === "A") {
        return `[${inner.trim()}](${node.getAttribute("href") ?? inner.trim()})`;
      }
      return inner;
    })
    .join("");
}

function listToMd(list) {
  const ordered = list.nodeName === "OL";
  let number = Number(list.getAttribute("start") ?? 1);
  const lines = [];

  for (const item of list.children) {
    const inlineNodes = [];
    const nested = [];
    for (const child of item.childNodes) {
      if (child.nodeName === "UL" || child.nodeName === "OL")
        nested.push(listToMd(child));
      else inlineNodes.push(child);
    }
    lines.push(`${ordered ? `${number++}.` : "-"} ${inlineToMd(inlineNodes).trim()}`);
    for (const block of nested)
      lines.push(...block.split("\n").map((line) => `  ${line}`));
  }
  return lines.join("\n");
}

function blocksToMd(container, blocks = []) {
  let inlineRun = [];
  const flush = () => {
    if (!inlineRun.length) return;
    const text = inlineToMd(inlineRun)
      .replace(/\n{3,}/g, "\n\n")
      .trim();
    if (text) blocks.push(text);
    inlineRun = [];
  };

  for (const node of container.childNodes) {
    if (node.nodeType === 3 || (node.nodeType === 1 && INLINE_TAGS.has(node.nodeName))) {
      inlineRun.push(node);
      continue;
    }
    if (node.nodeType !== 1) continue;

    if (node.nodeName === "UL" || node.nodeName === "OL") {
      flush();
      blocks.push(listToMd(node));
      continue;
    }
    if (node.nodeName === "H1" || node.nodeName === "H2" || node.nodeName === "H3") {
      flush();
      const text = blocksToMd(node).join("\n\n").trim();
      if (text) blocks.push(`${"#".repeat(Number(node.nodeName[1]))} ${text}`);
      continue;
    }
    if (node.nodeName === "BLOCKQUOTE") {
      flush();
      const text = blocksToMd(node).join("\n\n").trim();
      if (text)
        blocks.push(
          text
            .split("\n")
            .map((line) => `> ${line}`)
            .join("\n"),
        );
      continue;
    }
    if (["DIV", "P"].includes(node.nodeName)) {
      flush();
      blocksToMd(node, blocks);
      continue;
    }
    inlineRun.push(node);
  }
  flush();
  return blocks;
}

/** Serialize a contenteditable subtree to the markdown dialect the composer emits. */
export function toMarkdown(root) {
  return blocksToMd(root)
    .join("\n\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function inlineMarkdown(text, docRefs = "chip", files = null, editor = false) {
  const codeSpans = [];
  let out = escapeHtml(text);
  out = out.replace(/`([^`]+)`/g, (_, code) => {
    codeSpans.push(code);
    return `\u0000${codeSpans.length - 1}\u0000`;
  });

  out = out.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, label, href) => {
    if (href.startsWith("file:")) {
      const id = href.slice(5);
      const file = files?.[id];
      const thumb =
        file?.type?.startsWith("image/") && file?.preview
          ? `<img class="file-ref-thumb" src="${escapeHtml(file.preview)}" alt="" />`
          : icon("file", "file-ref-icon");
      const size = file?.size
        ? `<span class="file-ref-size">${escapeHtml(formatBytes(file.size))}</span>`
        : "";
      return `<span class="file-ref" data-file-id="${escapeHtml(id)}" data-label="${escapeHtml(label)}">${thumb}<span>${label}</span>${size}</span>`;
    }
    if (href.startsWith("doc:")) {
      const id = escapeHtml(href.slice(4));
      if (editor) {
        return `<span data-mention-id="${id}" data-kind="doc" data-label="${escapeHtml(label)}"></span>`;
      }
      if (docRefs === "link") {
        return `<a class="doc-link" href="#doc-${id}" data-doc-id="${id}">${label}</a>`;
      }
      return `<span class="doc-ref" data-doc-id="${id}">${icon("file", "doc-ref-icon")}<span>${label}</span></span>`;
    }
    if (/^(https?:|mailto:)/i.test(href)) {
      return `<a href="${href}" target="_blank" rel="noreferrer">${label}</a>`;
    }
    return label;
  });

  out = out.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
  out = out.replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<em>$2</em>");
  out = out.replace(
    // biome-ignore lint/suspicious/noControlCharactersInRegex: NUL marks the code spans taken out above
    /\u0000(\d+)\u0000/g,
    (_, index) => `<code>${codeSpans[Number(index)]}</code>`,
  );
  return out;
}

/** Render the composer's markdown dialect to chat-safe HTML. */
export function renderMarkdown(
  markdown = "",
  { docRefs = "chip", files = null, headingBase = 2, editor = false } = {},
) {
  const lines = String(markdown).replaceAll("\r\n", "\n").split("\n");
  const html = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i += 1;
      continue;
    }

    if (/^```(\w*)$/.test(line.trim())) {
      const code = [];
      i += 1;
      while (i < lines.length && lines[i].trim() !== "```") {
        code.push(lines[i]);
        i += 1;
      }
      i += 1;
      html.push(`<pre class="md-code"><code>${escapeHtml(code.join("\n"))}</code></pre>`);
      continue;
    }

    if (/^---+$/.test(line.trim())) {
      html.push('<hr class="md-rule" />');
      i += 1;
      continue;
    }

    const heading = line.match(/^(#{1,3})\s+(.*)$/);
    if (heading) {
      const level = heading[1].length + headingBase;
      html.push(
        `<h${level} class="md-heading">${inlineMarkdown(heading[2], docRefs, files, editor)}</h${level}>`,
      );
      i += 1;
      continue;
    }

    if (/^\s*\d+\.\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push(
          `<li>${inlineMarkdown(lines[i].replace(/^\s*\d+\.\s+/, ""), docRefs, files, editor)}</li>`,
        );
        i += 1;
      }
      html.push(`<ol class="md-list">${items.join("")}</ol>`);
      continue;
    }

    if (/^\s*[-*+]\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        items.push(
          `<li>${inlineMarkdown(lines[i].replace(/^\s*[-*+]\s+/, ""), docRefs, files, editor)}</li>`,
        );
        i += 1;
      }
      html.push(`<ul class="md-list">${items.join("")}</ul>`);
      continue;
    }

    if (/^>\s?/.test(line)) {
      const quoted = [];
      while (i < lines.length && /^>\s?/.test(lines[i])) {
        quoted.push(
          inlineMarkdown(lines[i].replace(/^>\s?/, ""), docRefs, files, editor),
        );
        i += 1;
      }
      html.push(`<blockquote class="md-quote">${quoted.join("<br>")}</blockquote>`);
      continue;
    }

    const paragraph = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^(```|#{1,3}\s|>\s?|\s*[-*+]\s+|\s*\d+\.\s+|---+$)/.test(lines[i])
    ) {
      paragraph.push(inlineMarkdown(lines[i], docRefs, files, editor));
      i += 1;
    }
    if (!paragraph.length) {
      paragraph.push(inlineMarkdown(lines[i], docRefs, files, editor));
      i += 1;
    }
    html.push(`<p>${paragraph.join("<br>")}</p>`);
  }

  return html.join("");
}

/** A compact single-line preview of markdown, used for queued messages. */
export function markdownPreview(markdown = "") {
  return String(markdown)
    .replace(/\[([^\]]+)\]\(doc:[^)]+\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[*_`>#-]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}
