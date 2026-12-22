import { createMemo, createSignal, For, Show } from "solid-js";
import { useDraftPanels } from "#composeables/useDraftPanels.ts";
import { useExtensionDrafts } from "#composeables/useExtensionDrafts.ts";
import { type ExtensionInfo, useExtensions } from "#composeables/useExtensions.ts";
import { useLocale } from "#composeables/useTranslation.ts";
import { config } from "#config";
import { formatDate } from "#utils/dateFormat.ts";
import { AddExtensionDialog } from "./AddExtensionDialog.tsx";
import { ExtensionVersionsDialog } from "./ExtensionVersionsDialog.tsx";
import { SwitchToggle } from "./SwitchToggle.tsx";
import { confirmDialog } from "#composeables/useDialogs.ts";

const AVATAR_COLORS = [
  "#e11d48",
  "#db2777",
  "#9333ea",
  "#7c3aed",
  "#4f46e5",
  "#2563eb",
  "#0891b2",
  "#059669",
  "#16a34a",
  "#ca8a04",
  "#ea580c",
  "#dc2626",
];

function initial(name: string) {
  return name.trim().charAt(0).toUpperCase() || "?";
}

function avatarColor(id: string) {
  let hash = 0;
  for (let i = 0; i < id.length; i++) {
    hash = (hash << 5) - hash + id.charCodeAt(i);
    hash |= 0;
  }
  return AVATAR_COLORS[Math.abs(hash) % AVATAR_COLORS.length];
}

export function ExtensionSettings() {
  const lang = useLocale();
  const { open: openDraft } = useDraftPanels();
  const drafts = useExtensionDrafts();
  const [showAdd, setShowAdd] = createSignal(false);
  const [versionsOf, setVersionsOf] = createSignal<ExtensionInfo | null>(null);

  const uploadAllowed = createMemo(() => {
    const raw = config().EXTENSION_ALLOWED_SOURCES;
    if (!raw) return true;
    return raw
      .split(",")
      .map((s) => s.trim())
      .includes("upload");
  });

  const {
    extensions,
    extensionErrors,
    isLoading,
    uploadError,
    isUploading,
    isDeleting,
    isUpdating,
    uploadExtension,
    deleteExtension,
    setExtensionEnabled,
    downloadPackage,
  } = useExtensions();

  async function handleExtensionSelect(file: File) {
    if (isUploading()) return;
    await uploadExtension(file);
  }

  async function handleDelete(extensionId: string) {
    if (
      !(await confirmDialog("Are you sure you want to delete this extension?", {
        tone: "danger",
      }))
    )
      return;
    await deleteExtension(extensionId);
  }

  return (
    <div class="flex flex-1 flex-col">
      <div class="space-y-4">
        <Show when={uploadError()}>
          <div class="rounded-control border border-danger-line bg-danger-soft p-3">
            <p class="text-danger-text text-ui">{uploadError()}</p>
          </div>
        </Show>

        <Show when={drafts().length > 0}>
          <ul class="divide-y divide-line overflow-hidden rounded-card border border-accent-line bg-accent-soft">
            <For each={drafts()}>
              {(draft) => (
                <li class="flex items-center justify-between gap-4 px-4 py-3">
                  <div class="min-w-0">
                    <p class="truncate font-medium text-ink text-ui">{draft.name}</p>
                    <p class="text-ink-muted text-ui-sm">
                      Draft of version {draft.version}, saved{" "}
                      {formatDate(draft.updatedAt, lang)}
                    </p>
                  </div>
                  <button
                    type="button"
                    class="button-link flex-none text-ui"
                    onClick={() => openDraft(draft.id)}
                  >
                    Review
                  </button>
                </li>
              )}
            </For>
          </ul>
        </Show>

        <Show
          when={!isLoading()}
          fallback={
            <div class="py-8 text-center text-ink-subtle text-ui-lg">
              Loading extensions...
            </div>
          }
        >
          <div class="grid @4xl:grid-cols-3 @6xl:grid-cols-4 @xl:grid-cols-2 grid-cols-1 gap-5">
            <For each={extensions()}>
              {(ext) => (
                <div class="group relative flex flex-col rounded-lg border border-line p-4 max-md:p-5 transition-colors hover:border-line-strong hover:bg-surface-hover">
                  <div class="flex items-start justify-between gap-3">
                    <div
                      class="flex h-12 w-12 shrink-0 items-center justify-center rounded-lg font-semibold text-size-large text-white"
                      style={{ "background-color": avatarColor(ext.id) }}
                    >
                      {initial(ext.name)}
                    </div>
                    <SwitchToggle
                      value={ext.enabled}
                      disabled={isUpdating()}
                      onInput={(enabled) => void setExtensionEnabled(ext.id, enabled)}
                    />
                  </div>

                  <div class="mt-3 flex-1">
                    <h3 class="truncate font-medium text-ink" title={ext.name}>
                      {ext.name}
                    </h3>
                    <Show when={ext.description}>
                      <p class="mt-1 line-clamp-2 text-ink-muted text-ui-sm">
                        {ext.description}
                      </p>
                    </Show>
                  </div>

                  <div class="mt-3 flex flex-wrap items-center gap-1.5">
                    <span class="whitespace-nowrap rounded-sm bg-surface-sunken px-1.5 py-0.5 font-mono text-ink-muted text-ui-sm">
                      v{ext.version}
                    </span>
                    <Show when={ext.entries.frontend}>
                      <span class="whitespace-nowrap rounded-sm bg-info-soft px-1.5 py-0.5 text-info-text text-ui-sm">
                        frontend
                      </span>
                    </Show>
                    <Show when={ext.entries.app}>
                      <span class="whitespace-nowrap rounded-sm bg-success-soft px-1.5 py-0.5 text-success-text text-ui-sm">
                        sandboxed app
                      </span>
                    </Show>
                    <Show when={ext.entries.view}>
                      <span class="whitespace-nowrap rounded-sm bg-accent-soft px-1.5 py-0.5 text-accent-text text-ui-sm">
                        view
                      </span>
                    </Show>
                  </div>

                  <div class="mt-3 flex items-center justify-between border-line border-t pt-3">
                    <span class="text-ink-subtle text-ui-sm">
                      {formatDate(ext.updatedAt, lang)}
                    </span>
                    <span class="flex items-center gap-3">
                      <button
                        type="button"
                        onClick={() => setVersionsOf(ext)}
                        class="button-link button-link-muted text-ui-sm"
                      >
                        Versions
                      </button>
                      <button
                        type="button"
                        onClick={() => downloadPackage(ext.id)}
                        class="button-link button-link-muted text-ui-sm"
                      >
                        Download
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleDelete(ext.id)}
                        disabled={isDeleting()}
                        class="button-link button-link-danger text-ui-sm"
                      >
                        Delete
                      </button>
                    </span>
                  </div>
                </div>
              )}
            </For>

            <For each={extensionErrors()}>
              {(item) => (
                <div class="flex flex-col rounded-lg border border-warning-line bg-warning-soft p-4">
                  <div class="flex items-start justify-between gap-3">
                    <div class="flex h-12 w-12 shrink-0 items-center justify-center rounded-lg bg-warning-line text-warning-text">
                      <svg
                        class="h-6 w-6"
                        fill="none"
                        viewBox="0 0 24 24"
                        stroke-width="2"
                        stroke="currentColor"
                        role="img"
                        aria-label="Invalid extension"
                      >
                        <title>Invalid extension</title>
                        <path
                          stroke-linecap="round"
                          stroke-linejoin="round"
                          d="M12 9v3.75m-9.303 3.376c-.866 1.5.217 3.374 1.948 3.374h14.71c1.73 0 2.813-1.874 1.948-3.374L13.949 3.378c-.866-1.5-3.032-1.5-3.898 0L2.697 16.126ZM12 15.75h.007v.008H12v-.008Z"
                        />
                      </svg>
                    </div>
                  </div>

                  <div class="mt-3 flex-1">
                    <h3 class="truncate font-mono text-ink text-ui-sm" title={item.id}>
                      {item.id}
                    </h3>
                    <p class="mt-1 line-clamp-2 text-warning-text text-ui-sm">
                      {item.error}
                    </p>
                  </div>

                  <div class="mt-3 flex items-center justify-between border-warning-line border-t pt-3">
                    <span class="text-warning-text text-ui-sm">Invalid</span>
                    <span class="flex items-center gap-3">
                      <button
                        type="button"
                        onClick={() => downloadPackage(item.id)}
                        class="button-link button-link-muted text-ui-sm"
                      >
                        Download
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleDelete(item.id)}
                        disabled={isDeleting()}
                        class="button-link button-link-danger text-ui-sm"
                      >
                        Delete
                      </button>
                    </span>
                  </div>
                </div>
              )}
            </For>

            {}
            <button
              type="button"
              onClick={() => setShowAdd(true)}
              class="flex min-h-[168px] flex-col items-center justify-center gap-3 rounded-lg border border-line border-dashed text-center transition-colors hover:border-line-strong hover:bg-surface-hover"
            >
              <span class="flex h-12 w-12 shrink-0 items-center justify-center rounded-lg bg-surface-sunken text-ink-subtle">
                {}
                <svg
                  class="h-6 w-6"
                  fill="none"
                  viewBox="0 0 24 24"
                  stroke-width="2"
                  stroke="currentColor"
                  aria-hidden="true"
                >
                  <path
                    stroke-linecap="round"
                    stroke-linejoin="round"
                    d="M12 4.5v15m7.5-7.5h-15"
                  />
                </svg>
              </span>
              <span class="text-ink-muted text-ui-lg">Add extension</span>
            </button>
          </div>
        </Show>
      </div>

      <Show when={versionsOf()} keyed>
        {(extension) => (
          <ExtensionVersionsDialog
            extension={extension}
            onClose={() => setVersionsOf(null)}
          />
        )}
      </Show>

      <AddExtensionDialog
        show={showAdd()}
        onUpdateShow={setShowAdd}
        installed={extensions()}
        uploadAllowed={uploadAllowed()}
        isUploading={isUploading()}
        uploadError={uploadError()}
        onUpload={handleExtensionSelect}
      />
    </div>
  );
}
