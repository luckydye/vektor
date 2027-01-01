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

type SaveMode = "revision" | "template";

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
  /** Keep editing state local to this editor instead of the page-wide singleton (e.g. docked panels). */
  isolated?: boolean;
};

type EditorState = {
  editing: typeof editing;
  setEditing: typeof setEditing;
  saveStatus: typeof saveStatus;
  saveError: typeof saveError;
  hasChanges: typeof hasChanges;
  setHasChanges: typeof setHasChanges;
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
      setEditing,
      saveStatus,
      saveError,
      hasChanges,
      setHasChanges,
      cancelCount,
      resetEditingState,
      shouldMountEditor,
    };
  }

  const [localEditing, setLocalEditing] = options.isolated
    ? createSignal(false)
    : [editing, setEditing];
  const [localSaveStatus, setLocalSaveStatus] = options.isolated
    ? createSignal<SaveStatus | "">("")
    : [saveStatus, setSaveStatus];
  const [localSaveError, setLocalSaveError] = options.isolated
    ? createSignal<Error | null>(null)
    : [saveError, setSaveError];
  const [localHasChanges, setLocalHasChanges] = options.isolated
    ? createSignal(false)
    : [hasChanges, setHasChanges];
  const [localCancelCount] = options.isolated ? createSignal(0) : [cancelCount];
  const resetLocalEditingState = () => {
    setLocalEditing(false);
    setLocalSaveStatus("");
    setLocalSaveError(null);
    setLocalHasChanges(false);
  };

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
    if (localSaveStatus() === "saving") return;
    clearSaveStatusTimer();
    setLocalSaveStatus("saving");
    setLocalSaveError(null);

    const content = getEditorHtml();
    if (!content) {
      setLocalSaveStatus("idle");
      return;
    }

    try {
      if (mode === "template") await markAsTemplate();
      if (!(await saveDocument(content, { publish: true }))) {
        setLocalSaveStatus("error");
        setLocalSaveError(
          new Error(documentSaveError() ?? "Could not publish the document"),
        );
        return;
      }
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      setLocalSaveStatus("error");
      setLocalSaveError(failure);
      toast.error(failure.message);
      return;
    }

    setLocalEditing(false);
    setLocalHasChanges(false);
    setLocalSaveStatus("saved");
    saveStatusTimer = setTimeout(() => {
      if (localSaveStatus() === "saved") {
        setLocalSaveStatus("idle");
      }
    }, 2000);

    if (mode === "template") toast.success("Published as template");
    else toast.success("Document published");
  }

  function registerSaveActions() {
    if (options?.isolated) return;
    Actions.register("document:save:publish", {
      title: "Publish Document",
      description: "Publish current document and exit edit mode",
      group: "edit",
      run: async () => finishEditing("revision"),
    });
    setSessionOpen(true);
  }

  function unregisterSaveActions() {
    if (options?.isolated) return;
    Actions.unregister("document:save:publish");
    setSessionOpen(false);
  }

  createEffect(() => {
    if (options?.isolated || !sessionOpen() || !documentId() || isTemplate()) return;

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
    setLocalSaveStatus("");
    setLocalSaveError(null);
    registerSaveActions();
    try {
      await collaboration.joinUntilReady();
    } catch (error) {
      if (error instanceof CollaborationJoinAbandoned) return;
      if (session === editorSession) {
        const failure = error instanceof Error ? error : new Error(String(error));
        setLocalSaveStatus("error");
        setLocalSaveError(failure);
        toast.error(`Could not start editing: ${failure.message}`);
        setLocalEditing(false);
      }
      return;
    }
    if (!localEditing() || session !== editorSession) return;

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
      setLocalSaveStatus(status);
      setLocalSaveError(error ? new Error(error) : null);
    }),
  );

  createEffect(
    on(localEditing, (isEditing) => {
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
      if (localEditing()) {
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
    editing: localEditing,
    setEditing: setLocalEditing,
    saveStatus: localSaveStatus,
    saveError: localSaveError,
    hasChanges: localHasChanges,
    setHasChanges: setLocalHasChanges,
    cancelCount: localCancelCount,
    resetEditingState: resetLocalEditingState,
    shouldMountEditor,
    canMountEditor,
    finishEditing,
    startEditorSession,
    stopEditorSession,
  };
}
