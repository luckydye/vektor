import { createMemo, For, Show } from "solid-js";
import type { ExtensionInfo } from "#api/client.ts";
import { useExtensionStore } from "#composeables/useExtensionStore.ts";
import { useLocale } from "#composeables/useTranslation.ts";
import { config } from "#config";
import { formatDate } from "#utils/dateFormat.ts";
import { Dialog } from "./Dialog.tsx";
import { FileDrop } from "./FileDrop.tsx";

interface Props {
  show?: boolean;
  onUpdateShow?: (value: boolean) => void;
  installed: ExtensionInfo[];
  uploadAllowed: boolean;
  isUploading: boolean;
  uploadError: string | null;
  onUpload: (file: File) => void | Promise<void>;
}

export function AddExtensionDialog(props: Props) {
  const lang = useLocale();
  const store = useExtensionStore(() => props.installed);

  const storeAllowed = createMemo(() => {
    if (config().MARKETPLACE_ENABLED !== "1") return false;
    const raw = config().EXTENSION_ALLOWED_SOURCES;
    if (!raw) return true;
    return raw
      .split(",")
      .map((source) => source.trim())
      .includes("marketplace");
  });

  function close() {
    props.onUpdateShow?.(false);
  }

  async function handleFile(file: File) {
    if (props.isUploading) return;
    await props.onUpload(file);
    close();
  }

  function pageUrl(extensionId: string): string | undefined {
    const registry = store.registry();
    return registry ? `${registry}/extensions/${extensionId}` : undefined;
  }

  async function handleInstall(extensionId: string) {
    await store.install(extensionId);
  }

  return (
    <Dialog
      show={props.show}
      title="Add extension"
      maxWidth="md:max-w-[64rem]"
      bodyClass="px-5 pb-5 overflow-y-auto"
      onUpdateShow={props.onUpdateShow}
    >
      <Show when={storeAllowed()}>
        <Show when={store.installError()}>
          <p class="mb-3 form-error">{store.installError()}</p>
        </Show>

        <Show when={store.error()}>
          <div class="mb-3 rounded-control border border-warning-line bg-warning-soft px-3 py-2">
            <p class="text-warning-text text-ui">
              {store.error()?.message ?? "Could not reach the extension store."}
            </p>
            <button
              type="button"
              onClick={() => void store.refresh()}
              class="mt-1 text-ui-sm text-warning-text underline"
            >
              Try again
            </button>
          </div>
        </Show>

        <input
          type="search"
          value={store.search()}
          onInput={(event) => store.setSearch(event.currentTarget.value)}
          placeholder="Search the store"
          class="form-control"
        />

        <Show
          when={!store.isLoading()}
          fallback={
            <p class="py-8 text-center text-ink-subtle text-ui-lg">
              Loading the extension store...
            </p>
          }
        >
          <div class="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
            <For each={store.listings()}>
              {(listing) => (
                <div class="flex flex-col rounded-lg border border-line p-4 transition-colors hover:border-line-strong hover:bg-surface-hover">
                  <div class="flex items-start gap-3">
                    <Show
                      when={listing.extension.icon}
                      fallback={
                        <div class="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg bg-surface-sunken font-semibold text-ink-subtle text-size-large">
                          {listing.extension.name.charAt(0).toUpperCase()}
                        </div>
                      }
                    >
                      <img
                        src={listing.extension.icon}
                        alt=""
                        class="h-11 w-11 shrink-0 rounded-lg"
                      />
                    </Show>
                    <div class="min-w-0 flex-1">
                      {}
                      <Show
                        when={pageUrl(listing.extension.id)}
                        fallback={
                          <h3
                            class="truncate font-medium text-ink"
                            title={listing.extension.name}
                          >
                            {listing.extension.name}
                          </h3>
                        }
                      >
                        <a
                          href={pageUrl(listing.extension.id)}
                          target="_blank"
                          rel="noreferrer"
                          class="group/link flex items-center gap-1 font-medium text-ink"
                          title={`${listing.extension.name} on the extension store`}
                        >
                          <span class="truncate group-hover/link:underline">
                            {listing.extension.name}
                          </span>
                          <svg
                            class="h-3.5 w-3.5 shrink-0 text-ink-subtle transition-colors group-hover/link:text-ink"
                            fill="none"
                            viewBox="0 0 24 24"
                            stroke-width="2"
                            stroke="currentColor"
                            aria-hidden="true"
                          >
                            <path
                              stroke-linecap="round"
                              stroke-linejoin="round"
                              d="M13.5 6H5.25A2.25 2.25 0 0 0 3 8.25v10.5A2.25 2.25 0 0 0 5.25 21h10.5A2.25 2.25 0 0 0 18 18.75V10.5m-10.5 6L21 3m0 0h-5.25M21 3v5.25"
                            />
                          </svg>
                        </a>
                      </Show>
                      <p class="truncate text-ink-subtle text-ui-sm">
                        {listing.extension.publisher}
                      </p>
                    </div>
                  </div>

                  <Show when={listing.extension.description}>
                    <p class="mt-3 line-clamp-2 text-ink-muted text-ui-sm">
                      {listing.extension.description}
                    </p>
                  </Show>

                  <div class="mt-3 mb-3 flex flex-wrap items-center gap-1.5">
                    <span class="whitespace-nowrap rounded-sm bg-surface-sunken px-1.5 py-0.5 font-mono text-ink-muted text-ui-sm">
                      v{listing.extension.version}
                    </span>
                    <Show when={listing.extension.capabilities.views}>
                      <span class="whitespace-nowrap rounded-sm bg-accent-soft px-1.5 py-0.5 text-accent-text text-ui-sm">
                        views
                      </span>
                    </Show>
                    <Show when={listing.extension.capabilities.jobs}>
                      <span class="whitespace-nowrap rounded-sm bg-info-soft px-1.5 py-0.5 text-info-text text-ui-sm">
                        jobs
                      </span>
                    </Show>
                    <Show when={listing.extension.capabilities.integrations}>
                      <span class="whitespace-nowrap rounded-sm bg-success-soft px-1.5 py-0.5 text-success-text text-ui-sm">
                        integration
                      </span>
                    </Show>
                  </div>

                  <div class="mt-auto flex items-center justify-between gap-2 border-line border-t pt-3">
                    <span class="text-ink-subtle text-ui-sm">
                      {formatDate(listing.extension.publishedAt, lang)}
                    </span>
                    <Show
                      when={listing.installed}
                      fallback={
                        <button
                          type="button"
                          disabled={store.isInstalling()}
                          onClick={() => void handleInstall(listing.extension.id)}
                          class="button-primary button-small"
                        >
                          {store.installingId() === listing.extension.id
                            ? "Installing..."
                            : "Install"}
                        </button>
                      }
                    >
                      <Show
                        when={listing.updateAvailable}
                        fallback={
                          <span class="py-1 text-ink-subtle text-ui-sm">
                            Installed
                          </span>
                        }
                      >
                        <button
                          type="button"
                          disabled={store.isInstalling()}
                          onClick={() => void handleInstall(listing.extension.id)}
                          class="button-outline button-small"
                          title={`Installed v${listing.installed?.version}`}
                        >
                          {store.installingId() === listing.extension.id
                            ? "Updating..."
                            : "Update"}
                        </button>
                      </Show>
                    </Show>
                  </div>
                </div>
              )}
            </For>
          </div>

          <Show when={store.listings().length === 0 && !store.error()}>
            <p class="py-10 text-center text-ink-subtle text-ui-lg">
              {store.total() === 0
                ? "The extension store is empty."
                : "No extensions match that search."}
            </p>
          </Show>
        </Show>
      </Show>

      {}
      <Show when={props.uploadAllowed}>
        <Show when={props.uploadError}>
          <p class="mt-4 form-error">{props.uploadError}</p>
        </Show>

        <div classList={{ "mt-5 border-line border-t pt-4": storeAllowed() }}>
          <FileDrop
            accept=".zip,application/zip"
            class="flex-row! cursor-pointer gap-2 rounded-lg px-4! py-3! text-left"
            onSelect={(file) => void handleFile(file)}
          >
            {({ isDragging, openPicker }) => (
              <>
                <span class="text-ink-subtle text-ui-sm">Built one yourself?</span>
                <button
                  type="button"
                  disabled={props.isUploading}
                  class="text-ui-sm underline disabled:opacity-50"
                  classList={{
                    "text-ink": isDragging(),
                    "text-ink-muted hover:text-ink": !isDragging(),
                  }}
                  onClick={(event) => {
                    event.stopPropagation();
                    openPicker();
                  }}
                >
                  {props.isUploading
                    ? "Uploading..."
                    : "Drag & drop a .zip or choose a file"}
                </button>
              </>
            )}
          </FileDrop>
        </div>
      </Show>

      <Show when={storeAllowed() && store.registry()}>
        <p class="mt-4 border-line border-t pt-3 text-ink-subtle text-ui-sm">
          {store.total()} available from {store.registry()}
        </p>
      </Show>
    </Dialog>
  );
}
