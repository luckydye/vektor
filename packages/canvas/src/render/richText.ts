import { type FontFace, fontFaces } from "./fonts.ts";
import { loadedImage } from "./images.ts";
import { remembered } from "./lru.ts";
import {
  type BlockSpacing,
  layoutText,
  type TextBlock,
  type TextLayout,
  type TextMarker,
  type TextOrigin,
  type TextRun,
  type TextStyle,
  type TextWidths,
  textWidths,
} from "./textLayout.ts";

export interface RichTextTheme {
  size: number;
  lineHeight: number;
  color: string;
  headings: readonly number[];
  headingLineHeight: number;
  headingColor: string;
  headingFace: FontFace;
  blockMargin: number;
  headingMargin: { top: number; bottom: number };
  listIndent: number;
  itemMargin: number;
  link: string;
  muted: string;
  codeBackground: string;
  divider: string;
  accent: string;
  preserveWhitespace?: boolean;
  classes?: Record<string, Partial<TextStyle>>;
  align?: "start" | "center" | "end";
  paragraphGap?: number;
}

/** The content of an editor at one moment, made anew for every change. */
export interface LiveText {
  root: HTMLElement;
}

/** Elements an editor adds that are not part of the text. */
const isEditorArtifact = (element: Element) =>
  element.classList.contains("ProseMirror-widget") ||
  element.classList.contains("ProseMirror-separator") ||
  element.classList.contains("ProseMirror-trailingBreak");

interface InlineState {
  bold: boolean;
  italic: boolean;
  mono: boolean;
  style: TextStyle;
}

interface BlockContext {
  indent: number;
  quote: boolean;
  preserve: boolean;
  item: boolean;
  marker: TextMarker | null;
  listDepth: number;
}

const BLOCK_TAGS = new Set([
  "P",
  "H1",
  "H2",
  "H3",
  "H4",
  "H5",
  "H6",
  "UL",
  "OL",
  "LI",
  "PRE",
  "BLOCKQUOTE",
  "HR",
  "TABLE",
  "DIV",
  "SECTION",
  "ARTICLE",
  "HEADER",
  "FOOTER",
  "FIGURE",
  "FIGCAPTION",
  "DETAILS",
  "SUMMARY",
  "LABEL",
]);

const BULLETS = ["•", "◦", "▪"];

function faceOf(state: Pick<InlineState, "bold" | "italic" | "mono">): FontFace {
  if (state.mono) return "mono";
  if (state.bold) return state.italic ? "boldItalic" : "bold";
  return state.italic ? "italic" : "regular";
}

function isBlock(node: Node): node is Element {
  return node instanceof Element && BLOCK_TAGS.has(node.tagName);
}

/** Text read from an editor comes with the origins of its characters. */
function richTextBlocks(source: string | LiveText, theme: RichTextTheme): TextBlock[] {
  const live = typeof source !== "string";
  const root = live
    ? source.root
    : new DOMParser().parseFromString(source, "text/html").body;
  const blocks: TextBlock[] = [];
  let taskIndex = 0;

  const baseStyle: TextStyle = { face: "regular", size: theme.size, color: theme.color };
  const spacing = (size: number, margin: number, lineHeight: number, indent: number) =>
    ({
      marginTop: margin * size,
      marginBottom: margin * size,
      indent,
      lineHeight,
    }) satisfies BlockSpacing;

  const classStyle = (element: Element, style: TextStyle): TextStyle => {
    let next = style;
    for (const name of element.classList) {
      const override = theme.classes?.[name];
      if (override) next = { ...next, ...override };
    }
    return next;
  };

  const inline = (node: Node, state: InlineState, runs: TextRun[], preserve: boolean) => {
    if (node.nodeType === Node.TEXT_NODE) {
      const raw = node.textContent ?? "";
      if (!live) {
        const text = preserve ? raw : raw.replace(/\s+/g, " ");
        if (text) runs.push({ text, style: state.style });
        return;
      }
      let text = "";
      const offsets: number[] = [];
      for (const { 0: part, index } of raw.matchAll(preserve ? /[^]/g : /\s+|\S/g)) {
        text += preserve || part.trim() ? part : " ";
        offsets.push(index);
      }
      offsets.push(raw.length);
      const origin = (index: number) => ({ node, offset: offsets[index] });
      if (text) runs.push({ text, style: state.style, origin });
      return;
    }
    if (!(node instanceof Element) || isEditorArtifact(node)) return;
    const tag = node.tagName;
    if (tag === "BR") {
      const parent = node.parentNode;
      if (!parent) throw new Error("A line break outside the text");
      const at = [...parent.childNodes].indexOf(node);
      const origin = (index: number) => ({ node: parent, offset: at + index });
      runs.push({ text: "\n", style: state.style, origin: live ? origin : undefined });
      return;
    }
    if (tag === "INPUT" || tag === "IMG" || tag === "SCRIPT" || tag === "STYLE") return;
    const next: InlineState = { ...state, style: classStyle(node, state.style) };
    if (tag === "STRONG" || tag === "B") next.bold = true;
    if (tag === "EM" || tag === "I") next.italic = true;
    if (tag === "CODE" || tag === "KBD" || tag === "SAMP") {
      next.mono = true;
      next.style = {
        ...next.style,
        size: next.style.size * 0.9,
        highlight: preserve ? undefined : theme.codeBackground,
      };
    }
    if (tag === "A") {
      next.style = {
        ...next.style,
        color: theme.link,
        underline: true,
        href: node.getAttribute("href") ?? undefined,
      };
    }
    if (tag === "S" || tag === "DEL" || tag === "STRIKE") {
      next.style = { ...next.style, strike: true };
    }
    const documentId = node.getAttribute("data-document-id");
    if (documentId) {
      next.style = { ...next.style, color: theme.link, href: `document:${documentId}` };
    }
    // Markdown, which shapes are painted from, has no underline and no highlight.
    if (tag === "U" && !live) next.style = { ...next.style, underline: true };
    if (tag === "MARK" && !live) next.style = { ...next.style, highlight: "#fef08a" };
    next.style = { ...next.style, face: faceOf(next) };
    for (const child of node.childNodes) inline(child, next, runs, preserve);
  };

  const originOf = (element: Element): TextOrigin | undefined =>
    live ? { node: element, offset: 0 } : undefined;

  const pushText = (
    runs: TextRun[],
    context: BlockContext,
    block: { size: number; margin: number; lineHeight: number },
    extra: Partial<Extract<TextBlock, { kind: "text" }>> = {},
  ) => {
    const style = runs[0]?.style ?? baseStyle;
    const marker = context.marker;
    context.marker = null;
    const margin = context.item ? theme.itemMargin / block.size : block.margin;
    blocks.push({
      kind: "text",
      runs: runs.length > 0 ? runs : [{ text: "", style }],
      spacing: spacing(block.size, margin, block.lineHeight, context.indent),
      marker: marker ?? undefined,
      bar: context.quote ? { color: theme.divider, width: 3 } : undefined,
      preserve: context.preserve,
      ...extra,
    });
  };

  const walk = (element: Element, context: BlockContext, state: InlineState) => {
    let pending: TextRun[] = [];
    const flush = () => {
      if (pending.some((run) => run.text.trim() !== "")) {
        pushText(pending, context, {
          size: state.style.size,
          margin: theme.blockMargin,
          lineHeight: theme.lineHeight,
        });
      }
      pending = [];
    };
    for (const child of element.childNodes) {
      if (child instanceof Element && isEditorArtifact(child)) continue;
      if (child instanceof Element && child.tagName === "IMG") {
        flush();
        const src = child.getAttribute("src");
        if (src) {
          blocks.push({
            kind: "image",
            src,
            spacing: spacing(state.style.size, theme.blockMargin, 1, context.indent),
          });
        }
        continue;
      }
      if (!isBlock(child)) {
        inline(child, state, pending, context.preserve);
        continue;
      }
      flush();
      block(child, context, state);
    }
    flush();
  };

  const block = (element: Element, context: BlockContext, inherited: InlineState) => {
    const tag = element.tagName;
    const state: InlineState = {
      ...inherited,
      style: classStyle(element, inherited.style),
    };
    const heading = /^H([1-6])$/.exec(tag);
    if (heading) {
      const size = theme.headings[Number(heading[1]) - 1];
      const style: TextStyle = {
        ...state.style,
        size,
        color: theme.headingColor,
        face: theme.headingFace,
      };
      const runs: TextRun[] = [];
      inline(element, { ...state, bold: true, style }, runs, false);
      for (const run of runs) run.style = { ...run.style, face: theme.headingFace };
      blocks.push({
        kind: "text",
        runs: runs.length > 0 ? runs : [{ text: "", style }],
        spacing: {
          marginTop: theme.headingMargin.top * size,
          marginBottom: theme.headingMargin.bottom * size,
          indent: context.indent,
          lineHeight: theme.headingLineHeight,
        },
        marker: context.marker ?? undefined,
        origin: originOf(element),
      });
      context.marker = null;
      return;
    }
    if (tag === "P") {
      const runs: TextRun[] = [];
      for (const child of element.childNodes)
        inline(child, state, runs, context.preserve);
      pushText(
        runs,
        context,
        {
          size: state.style.size,
          margin: theme.blockMargin,
          lineHeight: theme.lineHeight,
        },
        { origin: originOf(element) },
      );
      const pushed = blocks[blocks.length - 1];
      if (theme.paragraphGap && !context.item) {
        pushed.spacing = {
          ...pushed.spacing,
          marginTop: theme.paragraphGap * state.style.size,
        };
      }
      return;
    }
    if (tag === "HR") {
      blocks.push({
        kind: "rule",
        color: theme.divider,
        spacing: spacing(state.style.size, theme.blockMargin, 1, context.indent),
      });
      return;
    }
    if (tag === "PRE") {
      const runs: TextRun[] = [];
      const mono = {
        ...state,
        mono: true,
        style: { ...state.style, face: "mono" as const },
      };
      for (const child of element.childNodes) inline(child, mono, runs, true);
      const style = { ...mono.style, size: state.style.size * 0.9 };
      const last = runs.at(-1);
      if (last && !live) last.text = last.text.replace(/\n$/, "");
      blocks.push({
        kind: "text",
        runs:
          runs.length > 0 ? runs.map((run) => ({ ...run, style })) : [{ text: "", style }],
        origin: originOf(element.querySelector("code") ?? element),
        spacing: spacing(
          state.style.size,
          theme.blockMargin,
          theme.lineHeight,
          context.indent,
        ),
        box: { color: theme.codeBackground, padding: 8, radius: 4 },
        preserve: true,
      });
      return;
    }
    if (tag === "UL" || tag === "OL") {
      const depth = context.listDepth;
      const isTask = element.getAttribute("data-type") === "taskList";
      let number = Number(element.getAttribute("start") ?? 1);
      for (const item of element.children) {
        if (item.tagName !== "LI") continue;
        const checkbox = item.querySelector<HTMLInputElement>(
          ":scope input[type=checkbox]",
        );
        const marker: TextMarker =
          isTask || checkbox
            ? {
                kind: "checkbox",
                checked:
                  item.getAttribute("data-checked") === "true" ||
                  Boolean(checkbox?.checked),
                size: state.style.size * 0.9,
                color: theme.accent,
                index: taskIndex++,
              }
            : {
                kind: "text",
                text: tag === "OL" ? `${number++}.` : BULLETS[depth % BULLETS.length],
                style: { ...state.style, color: theme.muted, face: "regular" },
              };
        const itemContext = {
          ...context,
          indent: context.indent + theme.listIndent,
          item: true,
          marker,
          listDepth: depth + 1,
        };
        walk(item, itemContext, state);
        if (itemContext.marker) {
          pushText([], itemContext, {
            size: state.style.size,
            margin: theme.blockMargin,
            lineHeight: theme.lineHeight,
          });
        }
      }
      return;
    }
    if (tag === "BLOCKQUOTE") {
      walk(
        element,
        { ...context, indent: context.indent + 16, quote: true },
        {
          ...state,
          italic: true,
          style: {
            ...state.style,
            face: faceOf({ ...state, italic: true }),
            color: theme.muted,
          },
        },
      );
      return;
    }
    if (tag === "TABLE") {
      for (const row of element.querySelectorAll("tr")) {
        const cells = [...row.children].map((cell) => {
          const runs: TextRun[] = [];
          const header = cell.tagName === "TH";
          const cellState = header
            ? {
                ...state,
                bold: true,
                style: { ...state.style, face: faceOf({ ...state, bold: true }) },
              }
            : state;
          inline(cell, cellState, runs, false);
          return runs;
        });
        blocks.push({
          kind: "row",
          cells,
          border: theme.divider,
          spacing: {
            marginTop: 0,
            marginBottom: 0,
            indent: context.indent,
            lineHeight: theme.lineHeight,
          },
        });
      }
      return;
    }
    walk(element, context, state);
  };

  walk(
    root,
    {
      indent: 0,
      quote: false,
      preserve: theme.preserveWhitespace === true,
      item: false,
      marker: null,
      listDepth: 0,
    },
    { bold: false, italic: false, mono: false, style: baseStyle },
  );
  return blocks;
}

const layouts = new Map<string, Map<string, TextLayout | null>>();
const liveLayouts = new WeakMap<LiveText, Map<string, TextLayout | null>>();
const themeIds = new WeakMap<RichTextTheme, number>();
const themeIdsByContent = new Map<string, number>();
let nextThemeId = 0;

function themeId(theme: RichTextTheme): number {
  let id = themeIds.get(theme);
  if (id === undefined) {
    id = remembered(themeIdsByContent, JSON.stringify(theme), 4096, () => nextThemeId++);
    themeIds.set(theme, id);
  }
  return id;
}

function facesIn(blocks: readonly TextBlock[]): Set<FontFace> {
  const faces = new Set<FontFace>(["regular"]);
  for (const block of blocks) {
    if (block.kind === "text") {
      for (const run of block.runs) faces.add(run.style.face);
      if (block.marker?.kind === "text") faces.add(block.marker.style.face);
      if (block.marker?.kind === "checkbox") faces.add("bold");
    }
    if (block.kind === "row") {
      for (const cell of block.cells) for (const run of cell) faces.add(run.style.face);
    }
  }
  return faces;
}

const parsed = new Map<string, TextBlock[]>();

/** Layouts try many widths for the same text, which only has to be parsed once. */
function blocksOf(source: string | LiveText, theme: RichTextTheme): readonly TextBlock[] {
  if (typeof source !== "string") return richTextBlocks(source, theme);
  return remembered(parsed, `${themeId(theme)}|${source}`, 4096, () =>
    richTextBlocks(source, theme),
  );
}

const widths = new Map<string, TextWidths>();

/** The widths between which text can be laid out, or null until its fonts are loaded. */
export function richTextWidths(
  source: string,
  theme: RichTextTheme,
  invalidate: () => void,
): TextWidths | null {
  const key = `${themeId(theme)}|${source}`;
  const known = widths.get(key);
  if (known) return known;
  const blocks = blocksOf(source, theme);
  const fonts = fontFaces(facesIn(blocks), invalidate);
  return fonts && remembered(widths, key, 4096, () => textWidths(blocks, fonts));
}

export function richTextLayout(
  source: string | LiveText,
  theme: RichTextTheme,
  width: number,
  invalidate: () => void,
): TextLayout | null {
  let variants: Map<string, TextLayout | null>;
  if (typeof source === "string") {
    variants = remembered(layouts, source, 4096, () => new Map());
  } else {
    variants = liveLayouts.get(source) ?? new Map();
    liveLayouts.set(source, variants);
  }
  const key = `${themeId(theme)}|${width}|${imageRevision}`;
  const cached = variants.get(key);
  if (cached) return cached;
  const blocks = blocksOf(source, theme);
  const fonts = fontFaces(facesIn(blocks), invalidate);
  if (!fonts) return null;
  const layout = layoutText(blocks, fonts, {
    width,
    align: theme.align,
    imageAspect: (src) => {
      const image = loadedImage(src, () => {
        imageRevision++;
        invalidate();
      });
      return image ? image.naturalWidth / image.naturalHeight : null;
    },
  });
  if (variants.size > 8) variants.clear();
  variants.set(key, layout);
  return layout;
}

let imageRevision = 0;
