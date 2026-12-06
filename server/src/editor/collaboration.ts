import type { Editor } from "@tiptap/core";
import type { EditorState } from "@tiptap/pm/state";
import type { SheetSelection } from "@vektorapp/spreadsheet/presence";
import {
  absolutePositionToRelativePosition,
  getRelativeSelection,
  relativePositionToAbsolutePosition,
  ySyncPluginKey,
} from "y-prosemirror";
import * as Y from "yjs";
import type { CanvasToolId } from "#canvas/index.ts";
import type { PublicUserAppearance } from "#cosmetics/types.ts";
import { getAvatarColor } from "#utils/avatarColor.ts";

type ProsemirrorMapping = Map<Y.AbstractType<unknown>, unknown>;

export type EditorPresenceState = {
  kind: "editor";
  focused?: boolean;
  selection?: {
    anchor?: unknown;
    head?: unknown;
    absoluteAnchor?: number;
    absoluteHead?: number;
  } | null;
};

export type SpreadsheetPresenceState = {
  kind: "spreadsheet";
  table: {
    relativePosition?: unknown;
    absolutePosition: number;
  };
  selection: SheetSelection;
};

export type DocumentPresenceState = EditorPresenceState | SpreadsheetPresenceState;

export type CanvasPresenceState = {
  kind: "canvas";
  pointer: { x: number; y: number } | null;
  cursorColor?: string;
  view: { x: number; y: number; scale: number };
  selectionIds: string[];
  focusedNodeId: string | null;
  activeTool: CanvasToolId | null;
};

export type DocumentPresenceProfile = {
  clientId: string;
  user: {
    id: string;
    name: string;
    color?: string | null;
    appearance?: PublicUserAppearance;
  };
  state: DocumentPresenceState | null;
};

export type YSyncState = {
  doc: Y.Doc;
  type: Y.XmlFragment;
  binding: { mapping: ProsemirrorMapping };
};

function isYSyncState(value: unknown): value is YSyncState {
  const state = value as Partial<YSyncState> | null | undefined;
  return (
    state?.doc instanceof Y.Doc &&
    state?.type instanceof Y.XmlFragment &&
    state?.binding?.mapping instanceof Map
  );
}

export function findYSyncState(
  target: Editor | EditorState | null | undefined,
): YSyncState | null {
  const state = target && "state" in target ? target.state : target;
  if (!state) return null;

  const syncState: unknown = ySyncPluginKey.getState(state);
  return isYSyncState(syncState) ? syncState : null;
}

export function currentEditorPresenceState(
  editor: Editor | null | undefined,
): EditorPresenceState {
  if (!editor) {
    return { kind: "editor", focused: false, selection: null };
  }

  const syncState = findYSyncState(editor);
  if (!syncState?.binding) {
    return { kind: "editor", focused: false, selection: null };
  }

  try {
    const focused = editor.isFocused || editor.view.hasFocus();
    const selection = editor.state.selection;
    const { anchor, head } = getRelativeSelection(
      syncState.binding as Parameters<typeof getRelativeSelection>[0],
      editor.state,
    );
    return {
      kind: "editor",
      focused,
      selection: {
        anchor: Y.relativePositionToJSON(anchor),
        head: Y.relativePositionToJSON(head),
        absoluteAnchor: selection.anchor,
        absoluteHead: selection.head,
      },
    };
  } catch {
    return { kind: "editor", focused: false, selection: null };
  }
}

export function currentSpreadsheetPresenceState(
  editor: Editor,
  tablePosition: number,
  selection: SheetSelection,
): SpreadsheetPresenceState {
  const syncState = findYSyncState(editor);
  if (!syncState) {
    return {
      kind: "spreadsheet",
      table: { absolutePosition: tablePosition },
      selection,
    };
  }

  try {
    const relativePosition = absolutePositionToRelativePosition(
      tablePosition,
      syncState.type,
      syncState.binding.mapping as Parameters<
        typeof absolutePositionToRelativePosition
      >[2],
    );
    return {
      kind: "spreadsheet",
      table: {
        relativePosition: Y.relativePositionToJSON(relativePosition),
        absolutePosition: tablePosition,
      },
      selection,
    };
  } catch {
    return {
      kind: "spreadsheet",
      table: { absolutePosition: tablePosition },
      selection,
    };
  }
}

export function spreadsheetPresenceTablePosition(
  editor: Editor,
  state: SpreadsheetPresenceState,
): number | null {
  const syncState = findYSyncState(editor);
  const relativePosition = state.table.relativePosition;
  if (syncState && relativePosition) {
    try {
      const resolved = relativePositionToAbsolutePosition(
        syncState.doc,
        syncState.type,
        Y.createRelativePositionFromJSON(relativePosition as never),
        syncState.binding.mapping as Parameters<
          typeof relativePositionToAbsolutePosition
        >[3],
      );
      if (resolved !== null) return resolved;
    } catch {}
  }

  const absolutePosition = state.table.absolutePosition;
  return Number.isFinite(absolutePosition) ? absolutePosition : null;
}

export class CollaborationJoinAbandoned extends Error {
  constructor() {
    super("Left the document before it finished syncing");
    this.name = "CollaborationJoinAbandoned";
  }
}

export class CollaborationResetRequired extends Error {
  constructor() {
    super("The document was reopened from storage and has to be resynced");
    this.name = "CollaborationResetRequired";
  }
}

export function colorForPresenceProfile(profile: DocumentPresenceProfile) {
  if (profile.user.color && /^#[0-9a-f]{6}$/i.test(profile.user.color)) {
    return profile.user.color;
  }

  return getAvatarColor(profile.user.id || profile.clientId);
}
