import { createMemo, For, Show } from "solid-js";
import { canEdit } from "#acl/permissions.ts";
import { CreateShortcuts } from "#components/CreateShortcuts.tsx";
import { availableDocumentTypes } from "#components/documentTypes.ts";
import { FileDropOverlay } from "#components/FileDropOverlay.tsx";
import { Icon } from "#components/Icon.tsx";
import { SpaceActivityFeed } from "#components/SpaceActivityFeed.tsx";
import { SpaceBotChats } from "#components/SpaceBotChats.tsx";
import { useDocuments } from "#composeables/useDocuments.ts";
import { useSpace } from "#composeables/useSpace.ts";
import { useLocale, useTranslation } from "#composeables/useTranslation.ts";
import { useUploads } from "#composeables/useUploads.ts";
import { documentTypeIcon } from "#documents/icons.ts";
import { documentTitle } from "#documents/title.ts";
import { toAbsoluteUploadUrl } from "#files/fileTypes.ts";
import { formatRelativeTime } from "#utils/dateFormat.ts";
import { normalizeTimestamp } from "#utils/datetime.ts";
import { spacePath } from "#utils/spaceAddress.ts";

const EXCLUDED_RECENT_TYPES = new Set(["workflow-run", "file", "record"]);

/** Creating, bots, recent documents and recent changes: what a space opens with unless an app is its home. */
export function SpaceActivity() {
  const t = useTranslation();
  const lang = useLocale();

  const { currentSpace } = useSpace();
  const { documents } = useDocuments();
  const { uploadFile } = useUploads();
  const userCanEdit = createMemo(() => canEdit(currentSpace()?.userRole));

  const recentDocuments = createMemo(() =>
    [...documents()]
      .filter((doc) => !doc.archived && !EXCLUDED_RECENT_TYPES.has(doc.type ?? ""))
      .sort(
        (a, b) =>
          normalizeTimestamp(b.updatedAt).getTime() -
          normalizeTimestamp(a.updatedAt).getTime(),
      )
      .slice(0, 6),
  );

  async function uploadDroppedFile(file: File) {
    const spaceId = currentSpace()?.id;
    if (!spaceId || !userCanEdit()) return;

    try {
      await uploadFile(file, {
        spaceId,
        successToast: {
          duration: 8000,
          action: (result) => ({
            label: t("Copy link"),
            completedLabel: t("Copied"),
            run: () => navigator.clipboard.writeText(toAbsoluteUploadUrl(result.url)),
          }),
        },
      });
    } catch {}
  }

  return (
    <Show when={currentSpace()}>
      {(space) => (
        <FileDropOverlay
          disabled={!userCanEdit()}
          class="relative flex h-dvh flex-col overflow-hidden max-md:-mt-(--safe-area-top)"
          onSelect={(file) => void uploadDroppedFile(file)}
        >
          <inset-view class="@container min-h-0 flex-1 overflow-y-auto p-4 pt-[calc(1rem+var(--safe-area-top))] pb-[var(--mobile-dock-space)] content-pane md:px-5 md:py-6 @xl:px-10 @xl:py-8">
            <div class="mx-auto flex w-full max-w-(--document-width) flex-col gap-8">
              <header class="flex flex-wrap items-start justify-between gap-3">
                <div class="min-w-0 flex-1">
                  <h1 class="truncate font-semibold text-ink text-title tracking-[-0.02em]">
                    {space().name}
                  </h1>
                  <Show when={space().preferences?.description}>
                    {(description) => (
                      <p class="mt-1 text-ink-muted text-ui">{description()}</p>
                    )}
                  </Show>
                </div>

                <Show when={userCanEdit()}>
                  <CreateShortcuts
                    types={availableDocumentTypes(space().preferences)}
                    hrefOf={(type) => spacePath(space().slug, `/new?type=${type}`)}
                  />
                </Show>
              </header>

              <SpaceBotChats spaceSlug={space().slug} />

              <Show when={recentDocuments().length > 0}>
                <section class="flex flex-col gap-3">
                  <div class="flex items-center justify-between gap-3">
                    <div class="flex items-center gap-2">
                      <h2 class="font-semibold text-ink text-ui-lg">{t("Documents")}</h2>
                      <span class="rounded-pill border border-line bg-surface-sunken/70 px-2 py-px font-medium text-ink-muted text-ui-xs">
                        {recentDocuments().length}
                      </span>
                    </div>
                    <a
                      href={spacePath(space().slug, "/search")}
                      class="group inline-flex shrink-0 items-center gap-1 font-medium text-ink-muted text-ui-sm transition-colors hover:text-ink"
                    >
                      {t("View all")}
                      <span class="transition-transform group-hover:translate-x-0.5">
                        →
                      </span>
                    </a>
                  </div>

                  <div class="grid grid-cols-1 gap-3 @md:grid-cols-2 @2xl:grid-cols-3">
                    <For each={recentDocuments()}>
                      {(doc) => {
                        const docUrl = () => spacePath(space().slug, `/doc/${doc.slug}`);
                        return (
                          <page-target
                            class="block min-w-0 [&[data-dragging]]:opacity-50"
                            attr:data-document-id={doc.id}
                            attr:data-document-type={doc.type ?? undefined}
                            attr:data-space-id={space().id}
                            attr:data-document-url={docUrl()}
                          >
                            <a
                              href={docUrl()}
                              class="group flex h-full min-w-0 flex-col justify-between gap-3.5 rounded-panel border border-line bg-surface-sunken/45 p-4 shadow-e1 transition-colors hover:border-line-strong hover:bg-surface-sunken/80 active:bg-surface-active"
                            >
                              <div class="flex items-center justify-between gap-2">
                                <span class="inline-flex min-w-0 items-center gap-1.5 font-medium text-ink-muted text-ui-xs capitalize">
                                  <Icon
                                    class="h-3.5 w-3.5 shrink-0 text-ink-subtle group-hover:text-ink-muted"
                                    name={documentTypeIcon(doc.type)}
                                  />
                                  <span class="truncate">
                                    {doc.type || t("Document")}
                                  </span>
                                </span>
                                <Show when={doc.publishedRev === null}>
                                  <span class="shrink-0 rounded-pill border border-line bg-surface px-2 py-px font-medium text-ink-muted text-ui-xs">
                                    {t("Draft")}
                                  </span>
                                </Show>
                              </div>

                              <div class="min-w-0">
                                <div class="truncate font-semibold text-ink text-ui-lg">
                                  {documentTitle(doc, lang)}
                                </div>
                                <div class="mt-0.5 truncate text-ink-subtle text-ui-xs">
                                  {formatRelativeTime(doc.updatedAt, lang, {
                                    style: "narrow",
                                    maxDays: 7,
                                  })}
                                </div>
                              </div>
                            </a>
                          </page-target>
                        );
                      }}
                    </For>
                  </div>
                </section>
              </Show>

              <SpaceActivityFeed spaceId={space().id} limit={30} />
            </div>
          </inset-view>
        </FileDropOverlay>
      )}
    </Show>
  );
}
