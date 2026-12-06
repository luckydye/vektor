import { Extension } from "@tiptap/core";
import type { Plugin } from "@tiptap/pm/state";
import { redo, undo, ySyncPlugin, yUndoPlugin, yUndoPluginKey } from "y-prosemirror";
import type * as Y from "yjs";

export interface CollaborationOptions {
  document: Y.Doc | null;
  field: string;
  fragment: Y.XmlFragment | null;
}

declare module "@tiptap/core" {
  interface Commands<ReturnType> {
    collaboration: {
      undo: () => ReturnType;
      redo: () => ReturnType;
    };
  }
}

type RestorableUndoManager = Y.UndoManager & { restore?: () => void };

function keepUndoManagerAcrossViews(plugin: Plugin): Plugin {
  const createView = plugin.spec.view;

  plugin.spec.view = (view) => {
    const undoManager = yUndoPluginKey.getState(view.state)?.undoManager as
      | RestorableUndoManager
      | undefined;
    undoManager?.restore?.();
    if (undoManager) undoManager.restore = undefined;

    const pluginView = createView?.(view);

    return {
      ...pluginView,
      destroy: () => {
        if (undoManager) {
          const trackedItself = undoManager.trackedOrigins.has(undoManager);
          const observers = undoManager._observers;
          undoManager.restore = () => {
            if (trackedItself) undoManager.trackedOrigins.add(undoManager);
            undoManager.doc.on("afterTransaction", undoManager.afterTransactionHandler);
            undoManager._observers = observers;
          };
        }
        pluginView?.destroy?.();
      },
    };
  };

  return plugin;
}

export const Collaboration = Extension.create<CollaborationOptions>({
  name: "collaboration",
  priority: 1000,

  addOptions() {
    return { document: null, field: "default", fragment: null };
  },

  addCommands() {
    return {
      undo:
        () =>
        ({ tr, state, dispatch }) => {
          tr.setMeta("preventDispatch", true);
          if (!yUndoPluginKey.getState(state)?.undoManager.canUndo()) return false;
          return dispatch ? undo(state) : true;
        },
      redo:
        () =>
        ({ tr, state, dispatch }) => {
          tr.setMeta("preventDispatch", true);
          if (!yUndoPluginKey.getState(state)?.undoManager.canRedo()) return false;
          return dispatch ? redo(state) : true;
        },
    };
  },

  addKeyboardShortcuts() {
    return {
      "Mod-z": () => this.editor.commands.undo(),
      "Mod-y": () => this.editor.commands.redo(),
      "Shift-Mod-z": () => this.editor.commands.redo(),
    };
  },

  addProseMirrorPlugins() {
    const fragment =
      this.options.fragment ?? this.options.document?.getXmlFragment(this.options.field);
    if (!fragment) {
      throw new Error("Collaboration needs either a `document` or a `fragment`");
    }

    return [ySyncPlugin(fragment), keepUndoManagerAcrossViews(yUndoPlugin())];
  },
});
