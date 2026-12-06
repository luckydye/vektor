import type { Editor } from "@tiptap/core";
import type { ResolvedPos } from "@tiptap/pm/model";
import { type EditorState, Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet, type EditorView } from "@tiptap/pm/view";

export type SuggestionRange = { from: number; to: number };

export interface SuggestionProps<Item = unknown> {
  editor: Editor;
  range: SuggestionRange;
  query: string;
  text: string;
  items: Item[];
  command(item: Item): void;
  decorationNode: Element | null;
  clientRect(): DOMRect | null;
}

export interface SuggestionKeyDownProps {
  view: EditorView;
  event: KeyboardEvent;
  range: SuggestionRange;
}

export interface SuggestionRenderer<Item = unknown> {
  onStart?(props: SuggestionProps<Item>): void;
  onUpdate?(props: SuggestionProps<Item>): void;
  onKeyDown?(props: SuggestionKeyDownProps): boolean;
  onExit?(props: SuggestionProps<Item>): void;
}

export interface SuggestionConfig<Item = unknown> {
  char?: string;
  allowSpaces?: boolean;
  items?(props: { editor: Editor; query: string }): Item[] | Promise<Item[]>;
  render?(): SuggestionRenderer<Item>;
  command?(props: { editor: Editor; range: SuggestionRange; item: Item }): void;
  allow?(props: { editor: Editor; state: EditorState; range: SuggestionRange }): boolean;
}

export type SuggestionOptions<Item = unknown> = SuggestionConfig<Item> & {
  editor: Editor;
};

type SuggestionState = {
  active: boolean;
  range: SuggestionRange;
  query: string;
  text: string;
  decorationId: string;
};

const INACTIVE: SuggestionState = {
  active: false,
  range: { from: 0, to: 0 },
  query: "",
  text: "",
  decorationId: "",
};

let decorationCount = 0;

function findSuggestionMatch(
  $position: ResolvedPos,
  char: string,
  allowSpaces: boolean,
): { range: SuggestionRange; query: string; text: string } | null {
  const textBefore = $position.nodeBefore?.isText ? $position.nodeBefore.text : null;
  if (!textBefore) return null;

  let start = -1;
  for (let index = textBefore.length - 1; index >= 0; index--) {
    if (textBefore[index] !== char) continue;
    if (index === 0 || /\s/.test(textBefore[index - 1])) {
      start = index;
      break;
    }
  }
  if (start === -1) return null;

  const query = textBefore.slice(start + char.length);
  if (!allowSpaces && (/\s/.test(query) || query.includes(char))) return null;

  const from = $position.pos - textBefore.length + start;
  return { range: { from, to: $position.pos }, query, text: char + query };
}

export function suggestionPlugin<Item>({
  editor,
  char = "@",
  allowSpaces = false,
  items = () => [],
  render = () => ({}),
  command = () => {},
  allow = () => true,
}: SuggestionOptions<Item>): Plugin {
  const key = new PluginKey<SuggestionState>("suggestion");
  const renderer = render();

  let open = false;
  let lastProps: SuggestionProps<Item> | null = null;
  let latestRequest = 0;

  function buildProps(
    view: EditorView,
    state: SuggestionState,
    matched: Item[],
  ): SuggestionProps<Item> {
    const decorationNode = () =>
      view.dom.querySelector(`[data-suggestion-id="${state.decorationId}"]`);

    return {
      editor,
      range: state.range,
      query: state.query,
      text: state.text,
      items: matched,
      command: (item) => command({ editor, range: state.range, item }),
      decorationNode: decorationNode(),
      clientRect: () => {
        const rect = decorationNode()?.getBoundingClientRect();
        if (rect) return rect;

        try {
          const coords = view.coordsAtPos(view.state.selection.$anchor.pos);
          return new DOMRect(
            coords.left,
            coords.top,
            coords.right - coords.left,
            coords.bottom - coords.top,
          );
        } catch {
          return null;
        }
      },
    };
  }

  return new Plugin({
    key,

    state: {
      init: () => INACTIVE,

      apply(transaction, previous, _oldState, state) {
        if (transaction.getMeta(key)) return INACTIVE;

        const { selection } = transaction;
        if (!editor.isEditable || (!selection.empty && !editor.view.composing)) {
          return INACTIVE;
        }

        const match = findSuggestionMatch(selection.$from, char, allowSpaces);
        if (!match || !allow({ editor, state, range: match.range })) return INACTIVE;

        return {
          active: true,
          range: match.range,
          query: match.query,
          text: match.text,
          decorationId: previous.decorationId || `suggestion-${++decorationCount}`,
        };
      },
    },

    props: {
      handleKeyDown(view, event) {
        const state = key.getState(view.state);
        if (!state?.active) return false;

        if (renderer.onKeyDown?.({ view, event, range: state.range })) return true;
        if (event.key !== "Escape") return false;

        view.dispatch(view.state.tr.setMeta(key, { exit: true }));
        return true;
      },

      decorations(state) {
        const suggestion = key.getState(state);
        if (!suggestion?.active) return null;

        return DecorationSet.create(state.doc, [
          Decoration.inline(suggestion.range.from, suggestion.range.to, {
            nodeName: "span",
            class: "suggestion",
            "data-suggestion-id": suggestion.decorationId,
          }),
        ]);
      },
    },

    view: () => ({
      update: async (view, previousState) => {
        const previous = key.getState(previousState);
        const next = key.getState(view.state);
        if (!previous || !next) return;

        const moved =
          previous.range.from !== next.range.from || previous.range.to !== next.range.to;
        if (previous.active === next.active && !moved && previous.query === next.query) {
          return;
        }

        const request = ++latestRequest;

        if (!next.active) {
          if (!open) return;
          open = false;
          renderer.onExit?.(buildProps(view, previous, []));
          return;
        }

        const matched = await items({ editor, query: next.query });
        if (request !== latestRequest) return;

        lastProps = buildProps(view, next, matched);
        if (open) {
          renderer.onUpdate?.(lastProps);
        } else {
          open = true;
          renderer.onStart?.(lastProps);
        }
      },

      destroy: () => {
        if (!open || !lastProps) return;
        open = false;
        renderer.onExit?.(lastProps);
      },
    }),
  });
}
