import {
  type Accessor,
  createEffect,
  createMemo,
  createSignal,
  on,
  onCleanup,
} from "solid-js";
import { propertyValueToScalar } from "#documents/properties.ts";
import { templatePropertyKey, templatePropertyValue } from "#documents/templates.ts";
import { supportsDocumentEditor } from "#documents/types.ts";
import { CollaborationJoinAbandoned } from "#editor/collaboration.ts";
import { setEditSessionCancelHandler } from "#editor/editSession.ts";
import { Actions } from "#utils/actions.ts";
import { useQueryClient } from "./query.ts";
import type { CollaborationSession } from "./useCollaboration.ts";
import { type SaveStatus, useDocument } from "./useDocument.ts";
import { usePropertyMutations } from "./useProperties.ts";
import { useToast } from "./useToast.ts";

export type SaveMode = "revision" | "template";

export const [editing, setEditing] = createSignal(false);

export const [saveStatus, setSaveStatus] = createSignal<SaveStatus | "">("");
export const [saveError, setSaveError] = createSignal<Error | null>(null);

export const [hasChanges, setHasChanges] = createSignal(false);

export const [cancelCount, setCancelCount] = createSignal(0);

setEditSessionCancelHandler(() => {
  if (!editing()) return false;
  setEditing(false);
  setCancelCount((count) => count + 1);
  return true;
});

export function resetEditingState() {
  setEditing(false);
  setSaveStatus("");
  setSaveError(null);
  setHasChanges(false);
}

type UseEditorOptions = {
  spaceId: string;
  documentId: Accessor<string | undefined>;
  documentType: Accessor<string>;
  readonly: Accessor<boolean>;
  getEditorHtml: () => string | null;
  collaboration: Pick<CollaborationSession, "joinUntilReady" | "leave">;
  onSessionStarted?: () => void;
};

type EditorState = {
  editing: typeof editing;
  saveStatus: typeof saveStatus;
  saveError: typeof saveError;
  hasChanges: typeof hasChanges;
  cancelCount: typeof cancelCount;
  resetEditingState: typeof resetEditingState;
  shouldMountEditor: Accessor<boolean>;
};

type DocumentEditor = EditorState & {
  canMountEditor: Accessor<boolean>;
  finishEditing: (mode: SaveMode) => Promise<void>;
  startEditorSession: () => Promise<void>;
  stopEditorSession: () => void;
};

export function useEditor(): EditorState;
export function useEditor(options: UseEditorOptions): DocumentEditor;
export function useEditor(options?: UseEditorOptions): EditorState | DocumentEditor {
  const [shouldMountEditor, setShouldMountEditor] = createSignal(false);

  if (!options) {
    return {
      editing,
      saveStatus,
      saveError,
      hasChanges,
      cancelCount,
      resetEditingState,
      shouldMountEditor,
    };
  }

  const {
    spaceId,
    documentId,
    documentType,
    readonly,
    getEditorHtml,
    collaboration,
    onSessionStarted,
  } = options;

  const canMountEditor = createMemo(
    () => !readonly() && supportsDocumentEditor(documentType()),
  );
  const {
    document,
    saveStatus: documentSaveStatus,
    saveError: documentSaveError,
    saveDocument,
  } = useDocument(documentId, documentType);
  const isTemplate = createMemo(
    () =>
      propertyValueToScalar(document()?.properties?.[templatePropertyKey]) ===
      templatePropertyValue,
  );
  const { updateProperty } = usePropertyMutations();
  const queryClient = useQueryClient();
  const toast = useToast();

  const [sessionOpen, setSessionOpen] = createSignal(false);
  let editorSession = 0;
  let sessionActive = false;
  let sessionDocumentId: string | undefined;
  let saveStatusTimer: ReturnType<typeof setTimeout> | null = null;

  function clearSaveStatusTimer() {
    if (!saveStatusTimer) return;
    clearTimeout(saveStatusTimer);
    saveStatusTimer = null;
  }

  async function markAsTemplate() {
    const currentDocumentId = documentId();
    if (!currentDocumentId) {
      throw new Error("A draft has to be saved before it can become a template");
    }
    await updateProperty(currentDocumentId, templatePropertyKey, templatePropertyValue);
    queryClient.invalidateQueries({ queryKey: ["wiki_templates", spaceId] });
  }

  async function finishEditing(mode: SaveMode) {
    if (saveStatus() === "saving") return;
    clearSaveStatusTimer();
    setSaveStatus("saving");
    setSaveError(null);

    const content = getEditorHtml();
    if (!content) {
      setSaveStatus("idle");
      return;
    }

    try {
      if (mode === "template") await markAsTemplate();
      if (!(await saveDocument(content, { publish: true }))) {
        setSaveStatus("error");
        setSaveError(new Error(documentSaveError() ?? "Could not publish the document"));
        return;
      }
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      setSaveStatus("error");
      setSaveError(failure);
      toast.error(failure.message);
      return;
    }

    setEditing(false);
    setHasChanges(false);
    setSaveStatus("saved");
    saveStatusTimer = setTimeout(() => {
      if (saveStatus() === "saved") {
        setSaveStatus("idle");
      }
    }, 2000);

    if (mode === "template") toast.success("Published as template");
    else toast.success("Document published");
  }

  function registerSaveActions() {
    Actions.register("document:save:publish", {
      title: "Publish Document",
      description: "Publish current document and exit edit mode",
      group: "edit",
      run: async () => finishEditing("revision"),
    });
    setSessionOpen(true);
  }

  function unregisterSaveActions() {
    Actions.unregister("document:save:publish");
    setSessionOpen(false);
  }

  createEffect(() => {
    if (!sessionOpen() || !documentId() || isTemplate()) return;

    Actions.register("document:save:template", {
      title: "Publish as template",
      icon: () => "new-document",
      description: "Publish and offer this document as a starting point for new ones",
      group: "document",
      order: 45,
      run: async () => finishEditing("template"),
    });
    onCleanup(() => Actions.unregister("document:save:template"));
  });

  async function startEditorSession() {
    if (sessionActive && sessionDocumentId === documentId()) return;
    const session = ++editorSession;
    if (!canMountEditor()) return;
    sessionActive = true;
    sessionDocumentId = documentId();
    setSaveStatus("");
    setSaveError(null);
    registerSaveActions();
    try {
      await collaboration.joinUntilReady();
    } catch (error) {
      if (error instanceof CollaborationJoinAbandoned) return;
      if (session === editorSession) {
        const failure = error instanceof Error ? error : new Error(String(error));
        setSaveStatus("error");
        setSaveError(failure);
        toast.error(`Could not start editing: ${failure.message}`);
        setEditing(false);
      }
      return;
    }
    if (!editing() || session !== editorSession) return;

    setShouldMountEditor(true);
    onSessionStarted?.();
  }

  function stopEditorSession() {
    editorSession++;
    sessionActive = false;
    sessionDocumentId = undefined;
    unregisterSaveActions();
    setShouldMountEditor(false);
    collaboration.leave();
  }

  createEffect(
    on([documentSaveStatus, documentSaveError], ([status, error]) => {
      setSaveStatus(status);
      setSaveError(error ? new Error(error) : null);
    }),
  );

  createEffect(
    on(editing, (isEditing) => {
      if (isEditing) {
        void startEditorSession();
        return;
      }

      stopEditorSession();
    }),
  );

  createEffect(
    on(documentId, (currentDocumentId, previousDocumentId) => {
      if (currentDocumentId === previousDocumentId) return;
      if (sessionActive && sessionDocumentId === currentDocumentId) return;

      stopEditorSession();
      if (editing()) {
        void startEditorSession();
      }
    }),
  );

  onCleanup(() => {
    unregisterSaveActions();
    collaboration.leave();
    clearSaveStatusTimer();
  });

  return {
    editing,
    saveStatus,
    saveError,
    hasChanges,
    cancelCount,
    resetEditingState,
    shouldMountEditor,
    canMountEditor,
    finishEditing,
    startEditorSession,
    stopEditorSession,
  };
}
