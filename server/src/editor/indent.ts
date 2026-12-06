import type { Editor } from "@tiptap/core";
import { MAX_INDENT, nodesWithAttr } from "#documents/schema/specs.ts";

export const INDENT_TYPES = nodesWithAttr("indent");

export function shiftBlockIndent(editor: Editor, delta: number): boolean {
  const { state } = editor.view;
  const { from, to } = state.selection;
  const tr = state.tr;
  let changed = false;

  state.doc.nodesBetween(from, to, (node, pos) => {
    if (!INDENT_TYPES.includes(node.type.name)) return;
    const current = (node.attrs.indent as number) || 0;
    const next = Math.min(Math.max(current + delta, 0), MAX_INDENT);
    if (next !== current) {
      tr.setNodeMarkup(pos, undefined, { ...node.attrs, indent: next });
      changed = true;
    }
  });

  if (changed) editor.view.dispatch(tr);
  return changed;
}

export function indentEditor(editor: Editor): boolean {
  if (editor.isActive("tableCell") || editor.isActive("tableHeader")) {
    return false;
  }
  if (editor.isActive("taskItem")) {
    if (editor.can().sinkListItem("taskItem")) {
      editor.chain().focus().sinkListItem("taskItem").run();
    }
    return true;
  }
  if (editor.isActive("listItem")) {
    if (editor.can().sinkListItem("listItem")) {
      editor.chain().focus().sinkListItem("listItem").run();
    }
    return true;
  }
  if (!editor.state.selection.empty) {
    shiftBlockIndent(editor, 1);
    return true;
  }
  editor.view.dispatch(editor.state.tr.insertText("\t"));
  return true;
}

export function outdentEditor(editor: Editor): boolean {
  if (editor.isActive("tableCell") || editor.isActive("tableHeader")) {
    return false;
  }
  if (editor.isActive("taskItem")) {
    if (editor.can().liftListItem("taskItem")) {
      editor.chain().focus().liftListItem("taskItem").run();
    }
    return true;
  }
  if (editor.isActive("listItem")) {
    if (editor.can().liftListItem("listItem")) {
      editor.chain().focus().liftListItem("listItem").run();
    }
    return true;
  }
  const { selection } = editor.state;
  if (selection.empty) {
    const pos = selection.from;
    if (pos > 0 && editor.state.doc.textBetween(pos - 1, pos) === "\t") {
      editor.view.dispatch(editor.state.tr.delete(pos - 1, pos));
      return true;
    }
  }
  shiftBlockIndent(editor, -1);
  return true;
}

export function canIndent(editor: Editor): boolean {
  if (editor.isActive("tableCell") || editor.isActive("tableHeader")) return false;
  if (editor.isActive("taskItem")) return editor.can().sinkListItem("taskItem");
  if (editor.isActive("listItem")) return editor.can().sinkListItem("listItem");
  return !editor.state.selection.empty;
}

export function canOutdent(editor: Editor): boolean {
  if (editor.isActive("tableCell") || editor.isActive("tableHeader")) return false;
  if (editor.isActive("taskItem")) return editor.can().liftListItem("taskItem");
  if (editor.isActive("listItem")) return editor.can().liftListItem("listItem");

  const { state } = editor;
  const { selection } = state;
  if (selection.empty) {
    const pos = selection.from;
    if (pos > 0 && state.doc.textBetween(pos - 1, pos) === "\t") return true;
  }

  let indented = false;
  state.doc.nodesBetween(selection.from, selection.to, (node) => {
    if (
      INDENT_TYPES.includes(node.type.name) &&
      ((node.attrs.indent as number) || 0) > 0
    ) {
      indented = true;
    }
  });
  return indented;
}
