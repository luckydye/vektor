import { useNavigate } from "@solidjs/router";
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  onCleanup,
  onMount,
  Show,
} from "solid-js";
import { canEdit } from "#acl/permissions.ts";
import { api } from "#api/client.ts";
import { useQueryClient } from "#composeables/query.ts";
import { confirmDialog, promptDialog } from "#composeables/useDialogs.ts";
import { useDockedWindows } from "#composeables/useDockedWindows.ts";
import { useDocument, useDocumentContext } from "#composeables/useDocument.ts";
import { useDocumentSyncStatus } from "#composeables/useDocumentSyncStatus.ts";
import { setCancelCount, setEditing, useEditor } from "#composeables/useEditor.ts";
import { useHeaderImage } from "#composeables/useHeaderImage.ts";
import { usePropertyMutations } from "#composeables/useProperties.ts";
import { useSpace } from "#composeables/useSpace.ts";
import { useToast } from "#composeables/useToast.ts";
import { useTranslation } from "#composeables/useTranslation.ts";
import { useUserProfile } from "#composeables/useUserProfile.ts";
import { propertyValueToScalar } from "#documents/properties.ts";
import { templatePropertyKey, templatePropertyValue } from "#documents/templates.ts";
import { type ActionOptions, Actions } from "#utils/actions.ts";
import { registerScopedAction } from "#utils/scopedAction.ts";
import { Button } from "./Button.tsx";
import { ContextMenu, ContextMenuSeparator } from "./ContextMenu.tsx";
import { ContextMenuItem } from "./ContextMenuItem.tsx";
import { Contributors } from "./Contributors.tsx";
import {
  DocumentSharePopover,
  type SharePopoverTrigger,
} from "./DocumentSharePopover.tsx";
import { HeaderImageDialog } from "./HeaderImageDialog.tsx";
import type { IconName } from "./Icon.tsx";
import { Icon } from "./Icon.tsx";
import { SyncStatusIndicator } from "./SyncStatusIndicator.tsx";
import { saveDocumentTitle } from "./TitleEditor.tsx";
import { WorkflowEditorOverlay } from "./WorkflowEditorOverlay.tsx";
import { WorkflowRunButton } from "./WorkflowRunButton.tsx";

function runContextMenuAction(e: Event, name: string) {
  Actions.run(name);
  (e.target as Element | null)?.dispatchEvent(new CustomEvent("exit", { bubbles: true }));
}

function MenuActionItem(props: { name: string; options: ActionOptions; class?: string }) {
  const customIcon = () => props.options.icon?.() as IconName | undefined;
  const leadingIcon = () =>
    customIcon() ?? (props.options.extension ? "extension" : undefined);

  return (
    <ContextMenuItem
      class={props.class}
      onClick={(event) => runContextMenuAction(event, props.name)}
    >
      <div
        class="aspect-sqaure w-[1rem] flex-none"
        title={
          !customIcon() && props.options.extension
            ? props.options.extension.name
            : undefined
        }
      >
        <Icon name={leadingIcon()} class="align-middle" />
      </div>
      <span class="mr-2 block w-full text-left" data-action={props.name}>
        {props.options.title}
      </span>
      <Show when={customIcon() && props.options.extension}>
        {(extension) => (
          <span
            class="flex-none text-ink-subtle"
            title={extension().name}
            aria-label={extension().name}
          >
            <Icon name="extension" class="h-3.5 w-3.5 align-middle" />
          </span>
        )}
      </Show>
      <a-shortcut
        attr:data-shortcut={
          Actions.getShortcutsForAction(props.name)?.values().next().value
        }
      />
    </ContextMenuItem>
  );
}

interface Props {
  title?: string;
  headerImage?: string | null;
  tableOfContentsVisible?: boolean;
  onToggleTableOfContents?: () => void;
  onShowProperties?: () => void;
}

export function DocumentActions(props: Props) {
  const t = useTranslation();

  const navigate = useNavigate();
  const { currentSpaceId, currentSpace } = useSpace();
  const currentUser = useUserProfile();
  const { toggle: toggleDockedWindow } = useDockedWindows();
  const {
    supportsHeaderImage,
    changeHeaderImage,
    uploadHeaderImage,
    removeHeaderImage,
    dialogOpen,
  } = useHeaderImage();
  const { editing, saveStatus, saveError } = useEditor();
  const { documentContext, canUseDocumentEditor, hasPublishedVersion } =
    useDocumentContext();
  const toast = useToast();
  const queryClient = useQueryClient();

  const userCanEdit = createMemo(() => documentContext().userCanEdit);
  const userCanManageDocument = createMemo(() => canEdit(currentSpace()?.userRole));
  const documentId = createMemo(() => documentContext().documentId);
  const documentType = createMemo(() => documentContext().documentType);
  const syncStatus = useDocumentSyncStatus(
    () => currentSpaceId() ?? undefined,
    () => documentId() ?? undefined,
  );

  const { document } = useDocument(documentId);
  const { deleteProperty } = usePropertyMutations();
  const isTemplate = createMemo(
    () =>
      propertyValueToScalar(document()?.properties?.[templatePropertyKey]) ===
      templatePropertyValue,
  );

  const [isDuplicating, setIsDuplicating] = createSignal(false);
  let shareTrigger: SharePopoverTrigger | undefined;
  const [emailMuted, setEmailMuted] = createSignal(false);
  const [emailPreferenceLoaded, setEmailPreferenceLoaded] = createSignal(false);
  const isSaving = createMemo(() => saveStatus() === "saving");
  const publishDisabled = createMemo(() => isSaving());
  const isNewDocument = createMemo(() => !documentId());
  const showCancel = createMemo(() => !isNewDocument() && hasPublishedVersion());

  function startEditing() {
    if (!canUseDocumentEditor()) return;
    setEditing(true);
  }

  function openWorkflowEditor() {
    toggleDockedWindow("workflow-editor", {
      side: "right",
      width: 720,
      mode: "floating",
    });
  }

  function openWorkflowEditorFromMenu(e: Event) {
    openWorkflowEditor();
    (e.target as Element | null)?.dispatchEvent(
      new CustomEvent("exit", { bubbles: true }),
    );
  }

  function showPropertiesFromMenu(event: Event) {
    props.onShowProperties?.();
    (event.target as Element | null)?.dispatchEvent(
      new CustomEvent("exit", { bubbles: true }),
    );
  }

  async function renameFromMenu(event: Event) {
    (event.target as Element | null)?.dispatchEvent(
      new CustomEvent("exit", { bubbles: true }),
    );
    const spaceId = currentSpaceId();
    const docId = documentId();
    if (!spaceId || !docId) throw new Error("Renaming needs a saved document");
    const title = await promptDialog("", props.title ?? "", {
      title: t("Rename"),
      confirmLabel: t("Rename"),
    });
    if (title === null || title === props.title) return;
    await saveDocumentTitle(spaceId, docId, title, navigate);
  }

  function toggleTableOfContentsFromMenu(event: Event) {
    props.onToggleTableOfContents?.();
    (event.target as Element | null)?.dispatchEvent(
      new CustomEvent("exit", { bubbles: true }),
    );
  }

  registerScopedAction("document:print", {
    title: t("Print"),
    icon: () => "print",
    description: t("Print current document"),
    group: "document",
    order: 40,
    run: async () => {
      window.print();
    },
  });

  registerScopedAction("document:dev:copy-document-id", {
    title: t("Copy Document ID"),
    icon: () => "copy",
    description: t("Copy the current document ID to clipboard"),
    group: "document:dev",
    order: 20,
    run: async () => {
      const docId = documentId();
      if (!docId) return;
      await navigator.clipboard.writeText(docId);
    },
  });

  registerScopedAction("document:dev:copy-space-id", {
    title: t("Copy Space ID"),
    icon: () => "copy",
    description: t("Copy the current space ID to clipboard"),
    group: "document:dev",
    order: 30,
    run: async () => {
      const spaceId = currentSpaceId();
      if (!spaceId) return;
      await navigator.clipboard.writeText(spaceId);
    },
  });

  const [actionsView, setActionsView] = createSignal<[string, ActionOptions][]>([]);
  const [actions, setActions] = createSignal<[string, ActionOptions][]>([]);
  const [actionsDanger, setActionsDanger] = createSignal<[string, ActionOptions][]>([]);
  const [actionsDev, setActionsDev] = createSignal<[string, ActionOptions][]>([]);
  const [devMode, setDevMode] = createSignal(false);

  const showTableOfContents = createMemo(
    () => documentType() === "document" && !!props.onToggleTableOfContents,
  );
  const showWorkflowEdit = createMemo(
    () => documentType() === "workflow" && !!documentId() && userCanEdit(),
  );
  const showEditItem = createMemo(() => canUseDocumentEditor() && !editing());
  const showShareItem = createMemo(() => !!userCanManageDocument() && !!documentId());
  const showRenameItem = createMemo(() => !!userCanEdit() && !!documentId());

  const sections = createMemo(() => [
    showTableOfContents() || !!props.onShowProperties || actionsView().length > 0,
    showWorkflowEdit() ||
      showEditItem() ||
      showShareItem() ||
      showRenameItem() ||
      actions().length > 0 ||
      actionsDanger().length > 0,
  ]);
  const separatorBefore = (index: number) =>
    sections()[index] && sections().slice(0, index).some(Boolean);

  async function publishDocument(e: MouseEvent) {
    const action = Actions.get("document:save:publish");
    if (!action) return;
    await action.run();
    (e.target as Element)?.dispatchEvent(new CustomEvent("exit", { bubbles: true }));
  }

  function cancelEditing() {
    setEditing(false);
    setCancelCount((count) => count + 1);
    if (!documentId()) window.history.back();
  }

  function handleContextMenuMousedown(event: MouseEvent) {
    setDevMode(event.altKey || event.metaKey);
    if (devMode()) setActionsDev(Actions.group("document:dev"));
  }

  function refreshActionGroups() {
    setActionsView(Actions.group("document:view"));
    setActions(Actions.group("document"));
    setActionsDanger(Actions.group("document:danger"));
  }

  registerScopedAction("document:edit", {
    title: t("Edit Document"),
    description: t("Start editing mode for current document"),
    group: "edit",
    run: async () => startEditing(),
  });

  registerScopedAction("document:cancel", {
    title: t("Cancel Editing"),
    description: t("Discard editing mode for current document"),
    group: "edit",
    run: async () => {
      if (editing()) cancelEditing();
    },
  });

  onMount(() => {
    onCleanup(Actions.subscribe("actions:register", refreshActionGroups));
    onCleanup(Actions.subscribe("actions:unregister", refreshActionGroups));

    refreshActionGroups();
  });

  createEffect(() => {
    const spaceId = currentSpaceId();
    const currentDocumentId = documentId();
    setEmailPreferenceLoaded(false);
    if (!spaceId || !currentDocumentId || !currentUser()) return;

    let current = true;
    void api.space
      .getNotificationPreference(spaceId, currentDocumentId)
      .then(({ muted }) => {
        if (!current) return;
        setEmailMuted(muted);
        setEmailPreferenceLoaded(true);
      })
      .catch((error) => console.error("Failed to load document email preference", error));

    onCleanup(() => {
      current = false;
    });
  });

  createEffect(() => {
    const spaceId = currentSpaceId();
    const currentDocumentId = documentId();
    if (!spaceId || !currentDocumentId || !emailPreferenceLoaded()) return;

    const muted = emailMuted();
    const actionName = muted ? "document:unmute-email" : "document:mute-email";
    registerScopedAction(actionName, {
      title: muted ? t("Enable email notifications") : t("Mute email notifications"),
      icon: () => (muted ? "enable-notifications" : "mute-notifications"),
      description: muted
        ? t("Receive publication and comment emails for this document")
        : t("Stop publication and comment emails for this document"),
      group: "document",
      order: 35,
      run: async () => {
        const response = await api.space.setNotificationMuted(
          spaceId,
          !muted,
          currentDocumentId,
        );
        setEmailMuted(response.muted);
      },
    });
  });

  createEffect(() => {
    const spaceId = currentSpaceId();
    const currentDocumentId = documentId();
    if (!userCanManageDocument() || !spaceId || !currentDocumentId) return;

    registerScopedAction("document:duplicate", {
      title: t("Duplicate Document"),
      icon: () => "copy",
      description: t("Create a new document with this document's content"),
      group: "document",
      order: 25,
      run: async () => {
        if (isDuplicating()) return;

        setIsDuplicating(true);
        try {
          const source = await api.document.get(spaceId, currentDocumentId);
          const duplicate = await api.documents.post(spaceId, {
            content: source.content,
            properties: Object.fromEntries(
              Object.entries(source.properties).map(([key, value]) => [
                key,
                { value, type: source.propertyTypes?.[key] ?? null },
              ]),
            ),
            ...(source.type ? { type: source.type } : {}),
            ...(source.readonly ? { readonly: true } : {}),
          });
          navigate(`/doc/${duplicate.slug}`);
        } catch (error) {
          toast.error(
            error instanceof Error ? error.message : t("Failed to duplicate document"),
          );
        } finally {
          setIsDuplicating(false);
        }
      },
    });
  });

  createEffect(() => {
    const currentDocumentId = documentId();
    if (!currentDocumentId || !userCanEdit() || !isTemplate()) return;

    registerScopedAction("document:remove-template", {
      title: t("Remove from templates"),
      icon: () => "delete-entry",
      description: t("Stop offering this document when creating a new one"),
      group: "document",
      order: 46,
      run: async () => {
        await deleteProperty(currentDocumentId, templatePropertyKey);
        queryClient.invalidateQueries({ queryKey: ["wiki_templates", currentSpaceId()] });
      },
    });
  });

  createEffect(() => {
    if (userCanManageDocument() !== true || !documentId()) return;

    registerScopedAction("document:archive", {
      title: t("Archive Document"),
      icon: () => "archive-document",
      description: t("Archive current document"),
      group: "document:danger",
      order: 20,
      run: async () => {
        if (
          !(await confirmDialog(t("Are you sure you want to archive this document?"), {
            tone: "danger",
          }))
        )
          return;

        const spaceId = currentSpaceId();
        if (!spaceId) throw new Error("No space selected");
        if (!currentSpace()) throw new Error("No space loaded");

        const docId = documentId();
        if (!docId) return;

        await api.document.archive(spaceId, docId);

        navigate("/");
      },
    });
  });

  createEffect(() => {
    if (!userCanManageDocument() || !documentId() || !hasPublishedVersion()) return;

    registerScopedAction("document:unpublish", {
      title: t("Unpublish"),
      icon: () => "eye",
      description: t("Remove the published version of this document"),
      group: "document:danger",
      order: 30,
      run: async () => {
        if (
          !(await confirmDialog(t("Are you sure you want to unpublish this document?"), {
            tone: "danger",
          }))
        )
          return;

        const spaceId = currentSpaceId();
        if (!spaceId) throw new Error("No space selected");
        const docId = documentId();
        if (!docId) return;

        await api.document.patch(spaceId, docId, { publishedRev: null });
      },
    });
  });

  createEffect(() => {
    if (!userCanManageDocument() || !documentId()) return;

    registerScopedAction("document:share", {
      title: t("Share"),
      icon: () => "users-group",
      description: t("Invite people to this document or category"),
      group: "document:space",
      order: 10,
      run: async () => {
        shareTrigger?.show();
      },
    });
  });

  createEffect(() => {
    const currentDocumentId = documentId();
    if (
      userCanManageDocument() !== true ||
      !currentDocumentId ||
      !supportsHeaderImage(documentType())
    ) {
      return;
    }

    registerScopedAction("document:set-header", {
      title: props.headerImage ? t("Change header") : t("Add header image"),
      icon: () => "header-image",
      description: t("Set the header image for this document"),
      group: "document",
      order: 30,
      run: async () => changeHeaderImage(currentDocumentId),
    });

    if (props.headerImage) {
      registerScopedAction("document:remove-header", {
        title: t("Remove header image"),
        icon: () => "image",
        description: t("Remove the header image from this document"),
        group: "document:danger",
        order: 10,
        run: async () => removeHeaderImage(currentDocumentId),
      });
    }
  });

  return (
    <div
      id="document-actions"
      class="pointer-events-auto flex flex-none items-center gap-4xs"
    >
      <div class="mx-xs flex items-center gap-3xs">
        <SyncStatusIndicator status={syncStatus()} />
        <Show when={documentId()}>{(id) => <Contributors documentId={id()} />}</Show>
        <Show when={userCanManageDocument() && documentId()}>
          {(id) => (
            <DocumentSharePopover
              ref={(trigger) => {
                shareTrigger = trigger;
              }}
              documentId={id()}
              documentTitle={props.title}
              canManageLinks={userCanEdit()}
            />
          )}
        </Show>
      </div>

      <Show
        when={
          documentType() === "workflow" &&
          documentId() &&
          currentSpaceId() &&
          userCanEdit()
        }
      >
        <WorkflowRunButton
          documentId={documentId() as string}
          spaceId={currentSpaceId() as string}
        />
      </Show>

      <Show when={canUseDocumentEditor() && !editing()}>
        <button
          type="button"
          class="button-outline h-9 rounded-control! max-md:hidden"
          onClick={startEditing}
        >
          <Icon name="edit-document" />
          <span>{t("Edit")}</span>
        </button>
      </Show>

      <Show when={documentType() === "workflow" && documentId() && currentSpaceId()}>
        <WorkflowEditorOverlay
          documentId={documentId() as string}
          spaceId={currentSpaceId() as string}
        />
      </Show>

      <Show when={canUseDocumentEditor() && editing()}>
        <div class="flex items-center gap-2">
          {}
          <div class="relative flex">
            {}
            <Show when={saveStatus() === "error"}>
              <p
                role="alert"
                class="pointer-events-none absolute top-[calc(100%+9px)] right-0 z-[100] w-max max-w-[280px] rounded-md bg-red-600 px-2.5 py-1.5 text-size-small text-white shadow-large"
              >
                <span class="absolute -top-1 right-4 h-2 w-2 rotate-45 bg-red-600" />
                {saveError()?.message ?? t("Publishing failed")}
              </p>
            </Show>
            <Button
              class="h-9 rounded-control!"
              disabled={publishDisabled()}
              onClick={(e) => void publishDocument(e)}
            >
              <Icon name="publish" />
              <span>
                {isSaving() ? t("Saving…") : isNewDocument() ? t("Create") : t("Publish")}
              </span>
            </Button>
          </div>

          <Show when={showCancel()}>
            <Button
              variant="outline"
              class="h-9 rounded-control!"
              onClick={cancelEditing}
            >
              <Icon name="cancel" />
              <span>{t("Cancel")}</span>
            </Button>
          </Show>
        </div>
      </Show>

      {/* biome-ignore lint/a11y/noStaticElementInteractions: mousedown only reads the modifier keys that unlock the dev actions; the menu inside is the control. */}
      <div class="relative flex-none" onMouseDown={handleContextMenuMousedown}>
        <HeaderImageDialog
          show={dialogOpen()}
          onSelect={(file) => {
            const id = documentId();
            if (id) void uploadHeaderImage(id, file);
          }}
        />
        <ContextMenu
          ariaLabel={t("Document actions")}
          triggerVariant="outline"
          triggerClass="h-9 w-9 justify-center rounded-control! px-0 text-ink-muted!"
        >
          <Show when={showTableOfContents()}>
            <ContextMenuItem onClick={toggleTableOfContentsFromMenu}>
              <div class="aspect-sqaure w-[1rem] flex-none">
                <Icon name="list" class="align-middle" />
              </div>
              <span class="mr-2 block w-full text-left">
                {props.tableOfContentsVisible
                  ? t("Hide table of contents")
                  : t("Show table of contents")}
              </span>
            </ContextMenuItem>
          </Show>

          <Show when={props.onShowProperties}>
            <ContextMenuItem class="md:hidden" onClick={showPropertiesFromMenu}>
              <div class="aspect-sqaure w-[1rem] flex-none">
                <Icon name="generic-property" class="align-middle" />
              </div>
              <span class="mr-2 block w-full text-left">{t("Properties")}</span>
            </ContextMenuItem>
          </Show>

          <For each={actionsView()}>
            {([name, options]) => <MenuActionItem name={name} options={options} />}
          </For>

          <Show when={separatorBefore(1)}>
            <ContextMenuSeparator />
          </Show>

          <Show when={showWorkflowEdit()}>
            <ContextMenuItem onClick={openWorkflowEditorFromMenu}>
              <div class="aspect-sqaure w-[1rem] flex-none">
                <Icon name="edit-document" class="align-middle" />
              </div>
              <span class="mr-2 block w-full text-left">{t("Edit")}</span>
            </ContextMenuItem>
          </Show>

          <Show when={showEditItem()}>
            <ContextMenuItem
              class="md:hidden"
              onClick={(event) => runContextMenuAction(event, "document:edit")}
            >
              <div class="aspect-sqaure w-[1rem] flex-none">
                <Icon name="edit-document" class="align-middle" />
              </div>
              <span class="mr-2 block w-full text-left">{t("Edit")}</span>
            </ContextMenuItem>
          </Show>

          <Show when={showRenameItem()}>
            <ContextMenuItem
              class="md:hidden"
              onClick={(event) => void renameFromMenu(event)}
            >
              <div class="aspect-sqaure w-[1rem] flex-none">
                <Icon name="edit-entry" class="align-middle" />
              </div>
              <span class="mr-2 block w-full text-left">{t("Rename")}</span>
            </ContextMenuItem>
          </Show>

          <Show when={showShareItem()}>
            <ContextMenuItem
              class="md:hidden"
              onClick={(event) => runContextMenuAction(event, "document:share")}
            >
              <div class="aspect-sqaure w-[1rem] flex-none">
                <Icon name="users-group" class="align-middle" />
              </div>
              <span class="mr-2 block w-full text-left">{t("Share")}</span>
            </ContextMenuItem>
          </Show>

          <For each={actions()}>
            {([name, options]) => <MenuActionItem name={name} options={options} />}
          </For>

          <For each={actionsDanger()}>
            {([name, options]) => (
              <MenuActionItem
                name={name}
                options={options}
                class="text-orange-600 hover:text-orange-700"
              />
            )}
          </For>

          <Show when={devMode() && actionsDev().length > 0}>
            <ContextMenuSeparator />
            <For each={actionsDev()}>
              {([name, options]) => (
                <MenuActionItem name={name} options={options} class="text-ink-subtle" />
              )}
            </For>
          </Show>
        </ContextMenu>
      </div>
    </div>
  );
}
