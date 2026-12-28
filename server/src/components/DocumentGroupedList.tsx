import { spacePath, spaceUrl } from "#utils/spaceAddress.ts";
import "@atrium-ui/elements/calendar";
import "@atrium-ui/elements/popover";
import { createMemo, createSignal, For, type JSX, onMount, Show } from "solid-js";
import type { Category, DocumentWithProperties } from "#api/client.ts";
import { useSelection } from "#composeables/useSelection.ts";
import { useSpace } from "#composeables/useSpace.ts";
import { useLocale, useTranslation } from "#composeables/useTranslation.ts";
import { documentTypeIcon } from "#documents/icons.ts";
import { propertyValueToScalar, propertyValueToText } from "#documents/properties.ts";
import { isTransformableImageUrl } from "#files/transformUrl.ts";
import { cn } from "#utils/cn.ts";
import { formatDate } from "#utils/dateFormat.ts";
import { normalizeTimestamp } from "#utils/datetime.ts";
import { BottomBanner } from "./BottomBanner.tsx";
import { type FilePreviewItem, FilePreviews } from "./FilePreviews.tsx";
import { Icon } from "./Icon.tsx";
import { IconButton } from "./IconButton.tsx";
import { SearchSnippet } from "./SearchSnippet.tsx";

export type DocumentListItem = DocumentWithProperties & {
  snippet?: string;
  spaceId?: string;
  spaceSlug?: string;
};

interface Props {
  items: DocumentListItem[];
  categories?: Category[];
  emptyText?: string;
  showToolbar?: boolean;
  preserveOrder?: boolean;
  flat?: boolean;
  selectable?: boolean;
  splitAfter?: number;
  splitContent?: () => JSX.Element;
  batchActions?: (selectedIds: Set<string>, deselectAll: () => void) => JSX.Element;
  rowActions?: (doc: DocumentWithProperties) => JSX.Element;
}

const GROUP_ORDER = [
  "today",
  "yesterday",
  "earlier-this-week",
  "earlier-this-month",
  "older",
] as const;

type TimeGroup = (typeof GROUP_ORDER)[number];

function getTimeGroup(date: Date | string | number): TimeGroup {
  const d = normalizeTimestamp(date);
  const now = new Date();
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const yesterdayStart = new Date(todayStart);
  yesterdayStart.setDate(yesterdayStart.getDate() - 1);
  const weekStart = new Date(todayStart);
  weekStart.setDate(weekStart.getDate() - 7);
  const monthStart = new Date(todayStart);
  monthStart.setDate(monthStart.getDate() - 30);

  if (d >= todayStart) return "today";
  if (d >= yesterdayStart) return "yesterday";
  if (d >= weekStart) return "earlier-this-week";
  if (d >= monthStart) return "earlier-this-month";
  return "older";
}

function isImageUpload(doc: DocumentListItem): boolean {
  return doc.type === "file" && isTransformableImageUrl(doc.fileUrl);
}

export function DocumentGroupedList(props: Props) {
  const t = useTranslation();
  const lang = useLocale();

  const { currentSpace } = useSpace();

  onMount(() => {
    import("#editor/elements/page-target.ts");
  });

  const categoryBySlug = createMemo(() => {
    const map = new Map<string, Category>();
    for (const c of props.categories ?? []) map.set(c.slug, c);
    return map;
  });

  const [dateRangeStart, setDateRangeStart] = createSignal<Date | null>(null);
  const [dateRangeEnd, setDateRangeEnd] = createSignal<Date | null>(null);

  const dateRangeLabel = createMemo(() => {
    const start = dateRangeStart();
    const end = dateRangeEnd();
    if (!start && !end) return null;
    const fmt = (d: Date) =>
      d.toLocaleDateString(lang, {
        month: "short",
        day: "numeric",
        year: "numeric",
      });
    if (start && end) return `${fmt(start)} – ${fmt(end)}`;
    const single = start ?? end;
    return single ? fmt(single) : null;
  });

  function onCalendarChange(e: Event) {
    const value = (e.target as HTMLElement & { value?: string }).value ?? "";
    if (!value) {
      setDateRangeStart(null);
      setDateRangeEnd(null);
      return;
    }
    const [start, end] = value.split("/");
    setDateRangeStart(start ? new Date(start) : null);
    setDateRangeEnd(end ? new Date(end) : null);
  }

  function clearDateRange() {
    setDateRangeStart(null);
    setDateRangeEnd(null);
  }

  const filtered = createMemo(() => {
    let docs = props.items; // solid-reactivity-ok: memo body, re-reads per recompute
    const rangeStart = dateRangeStart();
    const rangeEnd = dateRangeEnd();
    if (rangeStart) {
      const start = rangeStart.getTime();
      docs = docs.filter((d) => normalizeTimestamp(d.updatedAt).getTime() >= start);
    }
    if (rangeEnd) {
      const end = new Date(rangeEnd);
      end.setDate(end.getDate() + 1);
      docs = docs.filter(
        (d) => normalizeTimestamp(d.updatedAt).getTime() < end.getTime(),
      );
    }
    if (props.preserveOrder && props.flat) return [...docs];

    return [...docs].sort(
      (a, b) =>
        normalizeTimestamp(b.updatedAt).getTime() -
        normalizeTimestamp(a.updatedAt).getTime(),
    );
  });

  function toGroup(id: TimeGroup, docs: DocumentListItem[], label: string | null) {
    return {
      id,
      label,
      count: docs.length,
      previews: docs.filter(isImageUpload).map(toPreviewItem),
      docs: docs.filter((doc) => !isImageUpload(doc)),
    };
  }

  function buildGroups(docs: DocumentListItem[], continuedFrom?: TimeGroup) {
    if (props.flat) return [toGroup("today", docs, null)];

    const map = new Map<TimeGroup, DocumentListItem[]>();
    for (const doc of docs) {
      const g = getTimeGroup(doc.updatedAt);
      if (!map.has(g)) map.set(g, []);
      map.get(g)?.push(doc);
    }
    return GROUP_ORDER.filter((g) => map.has(g)).map((g) => {
      const label = {
        today: t("Today"),
        yesterday: t("Yesterday"),
        "earlier-this-week": t("Earlier this week"),
        "earlier-this-month": t("Earlier this month"),
        older: t("Older"),
      }[g];
      return toGroup(
        g,
        map.get(g) ?? [],
        g === continuedFrom ? `${label} (${t("continued")})` : label,
      );
    });
  }

  const sections = createMemo(() => {
    const docs = filtered();
    const splitAfter = props.splitAfter; // solid-reactivity-ok: memo body, re-reads per recompute
    if (splitAfter === undefined || docs.length <= splitAfter) return [buildGroups(docs)];

    const above = buildGroups(docs.slice(0, splitAfter));
    return [above, buildGroups(docs.slice(splitAfter), above.at(-1)?.id)];
  });

  const allIds = createMemo(() => filtered().map((d) => d.id));
  const { selectedIds, toggleSelect, deselectAll } = useSelection(allIds);

  const [expandedPreviews, setExpandedPreviews] = createSignal(new Set<TimeGroup>());

  const [collapsed, setCollapsed] = createSignal(new Set<TimeGroup>());
  function toggleCollapse(groupId: TimeGroup) {
    const next = new Set(collapsed());
    if (next.has(groupId)) next.delete(groupId);
    else next.add(groupId);
    setCollapsed(next);
  }

  function docTitle(doc: DocumentListItem) {
    const title = doc.properties?.title ?? doc.properties?.name;
    return title ? propertyValueToText(title) : t("Untitled");
  }

  function docSpacePath(doc: DocumentListItem) {
    const path = `/doc/${doc.slug}`;
    return doc.spaceSlug
      ? spaceUrl(doc.spaceSlug, path)
      : spacePath(currentSpace()?.slug, path);
  }

  function toPreviewItem(doc: DocumentListItem): FilePreviewItem {
    return {
      id: doc.id,
      title: docTitle(doc),
      url: doc.fileUrl ?? "",
      size: doc.fileSize,
      documentUrl: docSpacePath(doc),
    };
  }

  function docCategoryName(doc: DocumentListItem): string | null {
    const category = doc.properties?.category;
    const slug = propertyValueToScalar(category) ?? "";
    if (!slug) return null;
    return categoryBySlug().get(slug)?.name ?? slug;
  }

  const selectionBar = () => (
    <Show when={selectedIds().size > 0}>
      <span class="px-2 text-ink-subtle text-ui-sm tabular-nums">
        {selectedIds().size} {t("selected")}
      </span>
      {props.batchActions?.(selectedIds(), deselectAll)}
      <span class="mx-0.5 h-6 w-px bg-surface-active" />
      <IconButton
        class="h-8 w-8"
        icon="cancel"
        label={t("Deselect all")}
        onClick={deselectAll}
      />
    </Show>
  );

  const floatingSelection = createMemo(
    () =>
      props.showToolbar === false && props.selectable !== false && selectedIds().size > 0,
  );

  return (
    <div classList={{ "pb-16": floatingSelection() }}>
      <Show when={props.showToolbar !== false}>
        <div class="mb-4 flex items-center gap-2">
          <a-popover-trigger>
            <button
              slot="trigger"
              type="button"
              class="flex items-center gap-1.5 rounded-control border bg-surface px-2.5 py-1.5 text-ui-sm transition-colors focus:outline-none focus:ring-1 focus:ring-primary-300"
              classList={{
                "border-accent-line text-accent-text": !!dateRangeLabel(),
                "border-line text-ink-muted": !dateRangeLabel(),
              }}
            >
              <Icon class="h-3.5 w-3.5" name="date" />
              <span>{dateRangeLabel() ?? t("Date range")}</span>
              <Show when={dateRangeLabel()}>
                {/* biome-ignore lint/a11y/useFocusableInteractive: a nested control inside the popover trigger; the trigger itself takes the focus. */}
                {/* biome-ignore lint/a11y/useSemanticElements: a <button> here would nest inside the trigger <button>, which is invalid HTML. */}
                <span
                  role="button"
                  onClick={(event) => {
                    event.stopPropagation();
                    clearDateRange();
                  }}
                  onKeyDown={(event) => {
                    if (event.key !== "Enter" && event.key !== " ") return;
                    event.stopPropagation();
                    clearDateRange();
                  }}
                  class="ml-0.5 text-accent-text hover:text-accent-text"
                >
                  <Icon class="h-3 w-3" name="cancel" />
                </span>
              </Show>
            </button>
            <a-popover class="group" placements="bottom-start">
              <div class="w-max pt-1 opacity-0 transition-opacity duration-100 group-[[enabled]]:opacity-100">
                <div class="w-72 origin-top-left scale-95 rounded-panel border border-line bg-surface p-2 shadow-e3 transition-all duration-150 group-[[enabled]]:scale-100">
                  <a-calendar
                    class="w-full"
                    mode="range"
                    week-start="1"
                    attr:value={
                      dateRangeStart() && dateRangeEnd()
                        ? `${dateRangeStart()?.toISOString().slice(0, 10)}/${dateRangeEnd()?.toISOString().slice(0, 10)}`
                        : undefined
                    }
                    on:change={onCalendarChange}
                    style={{
                      "--calendar-bg": "var(--color-surface)",
                      "--calendar-focus-outline": "var(--color-accent)",
                      "--calendar-highlight-bg": "var(--color-accent-soft)",
                      "--calendar-selected-bg": "var(--color-accent)",
                      "--calendar-selected-color": "var(--color-ink-on-accent)",
                      "--calendar-range-bg": "var(--color-accent-soft)",
                      "--calendar-hover-bg": "var(--color-surface-hover)",
                    }}
                  />
                </div>
              </div>
            </a-popover>
          </a-popover-trigger>

          <div class="flex-1" />

          {selectionBar()}
        </div>
      </Show>

      {}
      <Show when={floatingSelection()}>
        <BottomBanner>
          {}
          <div class="pointer-events-auto flex items-center gap-1 whitespace-nowrap rounded-card border border-line bg-surface/95 p-1.5 shadow-[0_10px_28px_rgba(15,23,42,0.14)] backdrop-blur-sm">
            {selectionBar()}
          </div>
        </BottomBanner>
      </Show>

      <Show
        when={filtered().length > 0}
        fallback={
          <div class="py-12 text-center text-ink-subtle text-ui-sm">
            {props.items.length === 0
              ? (props.emptyText ?? t("No documents"))
              : t("No documents in the selected date range")}
          </div>
        }
      >
        <div class="space-y-4">
          <For each={sections()}>
            {(groups, sectionIndex) => (
              <>
                <div class="space-y-4">
                  <For each={groups}>
                    {(group) => (
                      <div>
                        <Show when={group.label}>
                          <button
                            type="button"
                            class="mb-2 flex w-full items-center gap-2 text-left"
                            onClick={() => toggleCollapse(group.id)}
                          >
                            <Icon class="h-3.5 w-3.5 text-ink-subtle" name="activity" />
                            <span class="font-semibold text-ink-muted text-ui-sm">
                              {group.label}
                            </span>
                            <span class="rounded-full bg-surface-sunken px-1.5 py-0.5 font-medium text-ink-subtle text-ui-xs tabular-nums">
                              {group.count}
                            </span>
                            <div class="flex-1" />
                            <Icon
                              class={cn(
                                "h-4 w-4 text-ink-subtle transition-transform",
                                collapsed().has(group.id) && "-rotate-90",
                              )}
                              name="chevron-down"
                            />
                          </button>
                        </Show>

                        <a-expandable
                          attr:opened={collapsed().has(group.id) ? undefined : ""}
                          inert={collapsed().has(group.id)}
                          class="overflow-hidden"
                        >
                          <Show when={group.previews.length > 0}>
                            {}
                            <FilePreviews
                              class="mb-4 rounded-card border border-line bg-surface px-[2.375rem] py-4 max-md:grid-cols-3 max-md:gap-2 max-md:border-0 max-md:bg-transparent max-md:p-0"
                              items={group.previews}
                              selectedIds={selectedIds()}
                              onToggleSelect={toggleSelect}
                              expanded={expandedPreviews().has(group.id)}
                              onExpand={() =>
                                setExpandedPreviews(
                                  new Set(expandedPreviews()).add(group.id),
                                )
                              }
                            />
                          </Show>

                          <Show when={group.docs.length > 0}>
                            {}
                            <div class="max-h-[55vh] overflow-y-auto overscroll-contain rounded-card border border-line bg-surface max-md:max-h-none max-md:overflow-visible">
                              <For each={group.docs}>
                                {(doc, idx) => (
                                  <page-target
                                    attr:data-document-id={doc.id}
                                    attr:data-document-type={doc.type ?? undefined}
                                    attr:data-space-id={doc.spaceId ?? currentSpace()?.id}
                                    attr:data-document-url={docSpacePath(doc)}
                                    class="group/row relative flex items-center hover:bg-surface-hover has-[a:focus-visible]:ring-2 has-[a:focus-visible]:ring-accent has-[a:focus-visible]:ring-inset [&[data-dragging]]:opacity-50"
                                    classList={{
                                      "border-line border-t": idx() !== 0,
                                      "bg-surface-selected hover:bg-surface-selected":
                                        selectedIds().has(doc.id),
                                    }}
                                  >
                                    <Show
                                      when={props.selectable !== false}
                                      fallback={<div class="shrink-0 pl-3" />}
                                    >
                                      {/* biome-ignore lint/a11y/noStaticElementInteractions: the wrapper only stops the row's click from reaching the link; the checkbox is the control. */}
                                      {/* biome-ignore lint/a11y/useKeyWithClickEvents: nothing is activated here, so there is no keyboard equivalent to add. */}
                                      <div
                                        class="flex shrink-0 items-center self-stretch pl-3 max-md:hidden"
                                        onClick={(event) => event.stopPropagation()}
                                      >
                                        <input
                                          type="checkbox"
                                          checked={selectedIds().has(doc.id)}
                                          onClick={(event) => toggleSelect(doc.id, event)}
                                          tabindex={-1}
                                          class="h-3.5 w-3.5 cursor-pointer accent-accent opacity-0 transition-opacity group-focus-within/row:opacity-100 group-hover/row:opacity-100 max-md:opacity-100"
                                          classList={{
                                            "!opacity-100": selectedIds().has(doc.id),
                                          }}
                                        />
                                      </div>
                                    </Show>

                                    <a
                                      href={doc.fileUrl ?? docSpacePath(doc)}
                                      target={doc.fileUrl ? "_blank" : undefined}
                                      rel={
                                        doc.fileUrl ? "noopener noreferrer" : undefined
                                      }
                                      class="flex min-w-0 flex-1 items-center gap-3 px-3 py-2 focus-visible:outline-none max-md:px-4 max-md:py-3"
                                      onKeyDown={(event) => {
                                        if (event.key === "Enter") {
                                          if (props.selectable === false) return;
                                          event.preventDefault();
                                          toggleSelect(doc.id, event);
                                          return;
                                        }
                                        if (event.key !== " ") return;
                                        event.preventDefault();
                                        window.open(
                                          event.currentTarget.href,
                                          "_blank",
                                          "noopener",
                                        );
                                      }}
                                    >
                                      <Icon
                                        class="h-4 w-4 shrink-0 text-ink-disabled max-md:text-ink-subtle"
                                        name={documentTypeIcon(doc.type)}
                                      />

                                      <div class="min-w-0 flex-1">
                                        <p class="truncate font-medium text-ink text-ui-lg max-md:text-ui">
                                          {docTitle(doc)}
                                        </p>
                                        {}
                                        <p class="truncate text-ink-subtle text-ui-xs capitalize">
                                          {doc.type || t("Document")}
                                          <span class="md:hidden">
                                            {" · "}
                                            {formatDate(doc.updatedAt, lang)}
                                          </span>
                                        </p>
                                        <Show when={doc.snippet}>
                                          {(snippet) => (
                                            <SearchSnippet
                                              html={snippet()}
                                              class="mt-1"
                                            />
                                          )}
                                        </Show>
                                      </div>

                                      <Show when={docCategoryName(doc)}>
                                        <span class="shrink-0 rounded-full bg-surface-sunken px-2 py-0.5 font-medium text-ink-muted text-ui-xs max-md:hidden">
                                          {docCategoryName(doc)}
                                        </span>
                                      </Show>

                                      <span class="w-20 shrink-0 text-right text-ink-subtle text-ui-xs tabular-nums max-md:hidden">
                                        {formatDate(doc.updatedAt, lang)}
                                      </span>
                                    </a>

                                    {/* biome-ignore lint/a11y/noStaticElementInteractions: the wrapper only stops the row's click from reaching the link; the actions are the controls. */}
                                    {/* biome-ignore lint/a11y/useKeyWithClickEvents: nothing is activated here, so there is no keyboard equivalent to add. */}
                                    <div
                                      class="flex shrink-0 items-center gap-1 pr-3 opacity-0 transition-opacity group-focus-within/row:opacity-100 group-hover/row:opacity-100 max-md:hidden"
                                      onClick={(event) => event.stopPropagation()}
                                    >
                                      {props.rowActions?.(doc)}
                                    </div>
                                  </page-target>
                                )}
                              </For>
                            </div>
                          </Show>
                        </a-expandable>
                      </div>
                    )}
                  </For>
                </div>

                {}
                <Show
                  when={
                    sectionIndex() === 0 &&
                    props.splitAfter !== undefined &&
                    props.splitContent
                  }
                >
                  {props.splitContent?.()}
                </Show>
              </>
            )}
          </For>
        </div>
      </Show>
    </div>
  );
}
