import { Node } from "@tiptap/core";
import { type SuggestionConfig, suggestionPlugin } from "#editor/suggestion.ts";
import { nodeFromSpec } from "./specSchema.ts";

export type MentionAttributes = { id: string; label: string };

export interface MentionOptions {
  suggestion: SuggestionConfig<MentionAttributes>;
}

export const Mentions = Node.create<MentionOptions>({
  name: "mention",
  priority: 101,
  ...nodeFromSpec("mention"),

  addOptions() {
    return { suggestion: {} };
  },

  addKeyboardShortcuts() {
    return {
      Backspace: () =>
        this.editor.commands.command(({ tr, state }) => {
          const { empty, $from } = state.selection;
          const mention = $from.nodeBefore;
          if (!empty || mention?.type !== this.type) return false;

          tr.insertText("@", $from.pos - mention.nodeSize, $from.pos);
          return true;
        }),
    };
  },

  addProseMirrorPlugins() {
    return [
      suggestionPlugin<MentionAttributes>({
        editor: this.editor,
        char: "@",
        command: ({ editor, range, item }) => {
          const nodeAfter = editor.view.state.selection.$to.nodeAfter;
          const to = nodeAfter?.text?.startsWith(" ") ? range.to + 1 : range.to;

          editor
            .chain()
            .focus()
            .insertContentAt({ from: range.from, to }, [
              { type: this.name, attrs: item },
              { type: "text", text: " " },
            ])
            .run();

          const domSelection = editor.view.dom.ownerDocument.defaultView?.getSelection();
          if (domSelection?.rangeCount) domSelection.collapseToEnd();
        },
        allow: ({ state, range }) =>
          !!state.doc.resolve(range.from).parent.type.contentMatch.matchType(this.type),
        ...this.options.suggestion,
      }),
    ];
  },
});
