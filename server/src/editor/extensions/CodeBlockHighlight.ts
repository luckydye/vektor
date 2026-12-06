import { Extension } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet, type EditorView } from "@tiptap/pm/view";
import {
  type CodeTokenRange,
  ensureLanguage,
  grammarFor,
  normalizeLanguage,
  tokenRanges,
} from "#editor/prism.ts";

export const codeBlockHighlightKey = new PluginKey<DecorationSet>("codeBlockHighlight");

type CachedTokens = { language: string; ranges: CodeTokenRange[] };
const tokenCache = new WeakMap<ProseMirrorNode, CachedTokens>();

function rangesFor(node: ProseMirrorNode, language: string): CodeTokenRange[] {
  const cached = tokenCache.get(node);
  if (cached && cached.language === language) return cached.ranges;

  const grammar = grammarFor(language);
  if (!grammar) return [];

  const ranges = tokenRanges(node.textContent, grammar, language);
  tokenCache.set(node, { language, ranges });
  return ranges;
}

export function buildCodeBlockDecorations(
  doc: ProseMirrorNode,
  requestLanguage: (language: string) => void,
): Decoration[] {
  const decorations: Decoration[] = [];

  doc.descendants((node, pos) => {
    if (node.type.name !== "codeBlock") {
      return !node.isTextblock;
    }

    const language = normalizeLanguage(node.attrs.language);
    if (!language) return false;

    if (!grammarFor(language)) {
      requestLanguage(language);
      return false;
    }

    const start = pos + 1;
    for (const range of rangesFor(node, language)) {
      decorations.push(
        Decoration.inline(start + range.from, start + range.to, {
          class: range.className,
        }),
      );
    }

    return false;
  });

  return decorations;
}

export const CodeBlockHighlight = Extension.create({
  name: "codeBlockHighlight",

  addProseMirrorPlugins() {
    let editorView: EditorView | null = null;
    const requested = new Set<string>();

    const requestLanguage = (language: string) => {
      if (requested.has(language)) return;
      requested.add(language);

      void ensureLanguage(language).then((grammar) => {
        if (!grammar || !editorView || editorView.isDestroyed) return;
        editorView.dispatch(editorView.state.tr.setMeta(codeBlockHighlightKey, true));
      });
    };

    return [
      new Plugin<DecorationSet>({
        key: codeBlockHighlightKey,
        state: {
          init: (_config, state) =>
            DecorationSet.create(
              state.doc,
              buildCodeBlockDecorations(state.doc, requestLanguage),
            ),
          apply(tr, decorations) {
            if (!tr.docChanged && !tr.getMeta(codeBlockHighlightKey)) {
              return decorations.map(tr.mapping, tr.doc);
            }
            return DecorationSet.create(
              tr.doc,
              buildCodeBlockDecorations(tr.doc, requestLanguage),
            );
          },
        },
        props: {
          decorations: (state) => codeBlockHighlightKey.getState(state),
        },
        view(view) {
          editorView = view;
          return {
            destroy() {
              editorView = null;
            },
          };
        },
      }),
    ];
  },
});
