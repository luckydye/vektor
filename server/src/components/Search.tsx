import { useLocation, useNavigate } from "@solidjs/router";
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  Index,
  on,
  onCleanup,
  onMount,
  Show,
} from "solid-js";
import { canEdit } from "#acl/permissions.ts";
import type { DocumentWithProperties } from "#api/client.ts";
import { api, type PropertyFilter } from "#api/client.ts";
import { useInfiniteQuery, useQuery } from "#composeables/query.ts";
import { useCursorPagedList } from "#composeables/useCursorPagedList.ts";
import { confirmDialog } from "#composeables/useDialogs.ts";
import { useSpace } from "#composeables/useSpace.ts";
import { useLocale, useTranslation } from "#composeables/useTranslation.ts";
import { canonicalPropertyKey, DOCUMENT_TYPE_FILTER_KEY } from "#documents/properties.ts";
import { mergeFilters, parseSearchQuery } from "#search/query.ts";
import { brandTextColor } from "#utils/color.ts";
import { t as translate } from "#utils/lang.ts";
import { DocumentGroupedList, type DocumentListItem } from "./DocumentGroupedList.tsx";
import { Icon } from "./Icon.tsx";
import { IconButton } from "./IconButton.tsx";
import { PagerCursor } from "./PagerCursor.tsx";
import { SearchFilters } from "./SearchFilters.tsx";
import { type QueryProperty, SearchQueryInput } from "./SearchQueryInput.tsx";
import { SpaceLogo } from "./SpaceLogo.tsx";

interface Props {
  spaceId: string;
}

const OTHER_SPACES_SPLIT = 5;

function countLabel(lang: string, count: number, one: string, many: string): string {
  return translate(count === 1 ? one : many, lang).replace("{count}", String(count));
}

function ListSkeleton(props: { rows: number }) {
  const t = useTranslation();

  const widths = ["w-3/5", "w-4/5", "w-2/5", "w-3/4", "w-1/2"];

  return (
    <div
      role="status"
      aria-label={t("Loading…")}
      class="animate-pulse overflow-hidden rounded-card border border-line bg-surface"
    >
      <Index each={Array.from({ length: props.rows })}>
        {(_, index) => (
          <div
            class="flex items-center gap-3 py-2.5 pr-3 pl-[2.375rem]"
            classList={{ "border-line border-t": index !== 0 }}
          >
            <div class="h-4 w-4 shrink-0 rounded bg-skeleton" />
            <div class={`h-4 rounded bg-skeleton ${widths[index % widths.length]}`} />
          </div>
        )}
      </Index>
    </div>
  );
}

function OtherSpacesSkeleton() {
  return (
    <Index each={[0, 1]}>
      {() => (
        <div>
          <div class="mb-2 flex animate-pulse items-center gap-2">
            <div class="h-5 w-5 shrink-0 rounded-sm bg-skeleton-strong" />
            <div class="h-3.5 w-28 rounded bg-skeleton-strong" />
          </div>
          <ListSkeleton rows={2} />
        </div>
      )}
    </Index>
  );
}

export function Search(props: Props) {
  const t = useTranslation();
  const lang = useLocale();

  const { currentSpace, spaces } = useSpace();
  const navigate = useNavigate();
  const location = useLocation();
  const userCanEdit = createMemo(() => canEdit(currentSpace()?.userRole));

  const [searchQuery, setSearchQuery] = createSignal("");
  const [activeFilters, setActiveFilters] = createSignal<PropertyFilter[]>([]);
  const [hasSearched, setHasSearched] = createSignal(false);

  const parsedQuery = createMemo(() => parseSearchQuery(searchQuery()));
  const queryFilters = createMemo(() =>
    mergeFilters(activeFilters(), parsedQuery().filters),
  );

  const { data: spaceProperties } = useQuery({
    queryKey: createMemo(() => ["properties", props.spaceId]),
    queryFn: () => api.properties.get(props.spaceId),
  });

  const completionProperties = createMemo<QueryProperty[]>(() =>
    (spaceProperties() ?? [])
      .filter((property) => canonicalPropertyKey(property.name) !== "title")
      .map((property) =>
        property.name === DOCUMENT_TYPE_FILTER_KEY
          ? { name: "type" }
          : { name: property.name },
      )
      .filter((property) => !property.name.startsWith("_")),
  );

  const loadCompletionValues = async (key: string, prefix: string, limit: number) =>
    (
      await api.properties.values(
        props.spaceId,
        key === "type" ? DOCUMENT_TYPE_FILTER_KEY : key,
        { prefix, limit },
      )
    ).values;

  const [committedQuery, setCommittedQuery] = createSignal("");
  const [committedFilters, setCommittedFilters] = createSignal<PropertyFilter[]>([]);

  const {
    items: results,
    isFetching: isFetchingSearch,
    error: searchError,
    hasPrevPage: hasPrevSearchPage,
    hasNextPage: hasNextSearchPage,
    nextPage: nextSearchPage,
    prevPage: prevSearchPage,
  } = useCursorPagedList({
    queryKey: createMemo(() => [
      "search",
      props.spaceId,
      committedQuery(),
      JSON.stringify(committedFilters()),
    ]),
    fetcher: ({ limit, cursor }) => {
      const queryParams: {
        q?: string;
        limit: number;
        cursor?: string;
        filters?: string;
      } = { limit, cursor };
      if (committedQuery().trim()) queryParams.q = committedQuery();
      if (committedFilters().length > 0) {
        queryParams.filters = JSON.stringify(committedFilters());
      }
      return api.search.get(props.spaceId, queryParams).then((r) => ({
        items: r.results,
        nextCursor: r.nextCursor,
      }));
    },
    enabled: hasSearched,
    pageSize: 20,
  });

  const sortedResults = createMemo(() => [...results()].sort((a, b) => a.rank - b.rank));

  const { data: otherSpaceResults, isLoading: isLoadingOtherSpaces } = useQuery({
    queryKey: createMemo(() => [
      "search-other-spaces",
      props.spaceId,
      committedQuery(),
      JSON.stringify(committedFilters()),
    ]),
    queryFn: () =>
      api.search.otherSpaces({
        q: committedQuery(),
        excludeSpaceId: props.spaceId,
        filters:
          committedFilters().length > 0 ? JSON.stringify(committedFilters()) : undefined,
      }),
    enabled: () => hasSearched() && committedQuery().trim().length > 0,
  });

  const spaceBranding = createMemo(() => {
    const branding = new Map<string, { color?: string; logoSvg?: string }>();
    for (const space of spaces() ?? []) {
      branding.set(space.id, {
        color: space.preferences?.brandColor,
        logoSvg: space.preferences?.logoSvg,
      });
    }
    return branding;
  });

  const otherSpaceGroups = createMemo(() => {
    const groups = new Map<
      string,
      {
        id: string;
        name: string;
        color?: string;
        logoSvg?: string;
        items: DocumentListItem[];
      }
    >();

    for (const result of otherSpaceResults() ?? []) {
      const group = groups.get(result.spaceId) ?? {
        id: result.spaceId,
        name: result.spaceName,
        ...spaceBranding().get(result.spaceId),
        items: [],
      };
      group.items.push(result as unknown as DocumentListItem);
      groups.set(result.spaceId, group);
    }

    return [...groups.values()];
  });

  const otherSpacesPending = createMemo(
    () => isLoadingOtherSpaces() && committedQuery().trim().length > 0,
  );

  const showOtherSpaces = createMemo(
    () => (otherSpaceGroups().length > 0 || otherSpacesPending()) && !hasPrevSearchPage(),
  );

  const holdBackResults = createMemo(() => showOtherSpaces() && otherSpacesPending());

  const visibleResults = createMemo(() =>
    holdBackResults() ? sortedResults().slice(0, OTHER_SPACES_SPLIT) : sortedResults(),
  );

  const otherSpacesSection = () => (
    <Show when={otherSpacesPending() || otherSpaceGroups().length > 0}>
      <div class="my-5 rounded-card border border-line bg-surface px-4 py-3.5">
        {}
        <div class="mb-4 flex items-center gap-2">
          <Icon class="h-3 w-3 text-ink-subtle" name="folder" />
          <span class="font-medium text-ink-muted text-ui-xs">
            {t("Results in other Spaces you have access to")}
          </span>
          <div class="h-px flex-1 bg-line" />
        </div>

        {}
        <div class="space-y-5" aria-busy={otherSpacesPending()}>
          <Show when={!otherSpacesPending()} fallback={<OtherSpacesSkeleton />}>
            <For each={otherSpaceGroups()}>
              {(group) => (
                <div>
                  <div class="mb-2 flex items-center gap-2">
                    {}
                    <div
                      class="flex h-5 w-5 shrink-0 items-center justify-center overflow-hidden rounded-sm"
                      classList={{ "bg-accent": !group.logoSvg }}
                      style={
                        group.logoSvg ? undefined : { "background-color": group.color }
                      }
                    >
                      <SpaceLogo
                        logoSvg={group.logoSvg}
                        class="block h-full w-full object-contain"
                        fallbackClass="text-white [&>svg]:h-3 [&>svg]:w-3 [&>svg]:object-contain"
                      />
                    </div>
                    <span
                      class="truncate font-semibold text-accent-text text-ui-sm"
                      style={{ color: brandTextColor(group.color) }}
                    >
                      {group.name}
                    </span>
                    <span class="rounded-full bg-surface-sunken px-1.5 py-0.5 font-medium text-ink-muted text-ui-xs tabular-nums">
                      {group.items.length}
                    </span>
                  </div>

                  <DocumentGroupedList
                    items={group.items}
                    flat
                    selectable={false}
                    showToolbar={false}
                    preserveOrder
                  />
                </div>
              )}
            </For>
          </Show>
        </div>
      </div>
    </Show>
  );

  const updateUrlParams = () => {
    const query = new URLSearchParams(location.search);
    if (searchQuery().trim()) query.set("q", searchQuery());
    else query.delete("q");
    if (activeFilters().length > 0) {
      query.set("filters", JSON.stringify(activeFilters()));
    } else {
      query.delete("filters");
    }
    const search = query.toString();
    navigate(`${location.pathname}${search ? `?${search}` : ""}`, {
      replace: true,
      resolve: false,
    });
  };

  const documentsPageSize = 50;

  const {
    data: documentsData,
    fetchNextPage,
    hasNextPage: hasMoreDocuments,
    isFetchingNextPage,
    isLoading: isLoadingDocuments,
  } = useInfiniteQuery({
    queryKey: createMemo(() => ["documents", props.spaceId]),
    queryFn: async ({ pageParam }: { pageParam: string | undefined }) =>
      await api.documents.get(props.spaceId, {
        limit: documentsPageSize,
        cursor: pageParam,
        includeFiles: true,
      }),
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    initialPageParam: undefined,
  });

  const allDocuments = createMemo(() => {
    if (hasSearched()) return [];
    return documentsData()?.pages.flatMap((page) => page.documents) ?? [];
  });

  const handleScroll = () => {
    if (hasSearched()) return;
    if (isFetchingNextPage() || !hasMoreDocuments()) return;

    const scrollPosition = window.innerHeight + window.scrollY;
    const threshold = document.documentElement.scrollHeight - 500;

    if (scrollPosition >= threshold) fetchNextPage();
  };

  onMount(() => {
    window.addEventListener("scroll", handleScroll);
    onCleanup(() => window.removeEventListener("scroll", handleScroll));
  });

  createEffect(
    on(
      () => location.search,
      () => {
        const urlParams = new URLSearchParams(location.search);
        const queryParam = urlParams.get("q");
        const filtersParam = urlParams.get("filters");

        let filters: PropertyFilter[] = [];
        if (filtersParam) {
          try {
            const parsed = JSON.parse(filtersParam);
            if (Array.isArray(parsed)) filters = parsed;
          } catch {}
        }

        const parsed = parseSearchQuery(queryParam ?? "");
        setSearchQuery(queryParam ?? "");
        setActiveFilters(filters);
        setCommittedQuery(parsed.text);
        setCommittedFilters(mergeFilters(filters, parsed.filters));
        setHasSearched(Boolean(queryParam || filtersParam));
      },
    ),
  );

  const handleSearch = () => {
    const hasQuery = parsedQuery().text.length > 0;
    const hasFilters = queryFilters().length > 0;

    if (!hasQuery && !hasFilters) {
      setHasSearched(false);
      setCommittedQuery("");
      setCommittedFilters([]);
      updateUrlParams();
      return;
    }

    setCommittedQuery(parsedQuery().text);
    setCommittedFilters(queryFilters());
    setHasSearched(true);
    updateUrlParams();
  };

  const clear = () => {
    setSearchQuery("");
    setCommittedQuery("");
    if (activeFilters().length > 0) {
      setCommittedFilters([...activeFilters()]);
      setHasSearched(true);
    } else {
      setHasSearched(false);
      setCommittedFilters([]);
    }
    updateUrlParams();
  };

  const canSearch = createMemo(
    () => parsedQuery().text.length > 0 || queryFilters().length > 0,
  );

  const isSearchBusy = createMemo(() => hasSearched() && isFetchingSearch());

  const showResultsSkeleton = createMemo(
    () => isSearchBusy() && sortedResults().length === 0,
  );

  const resultsAreStale = createMemo(() => isSearchBusy() && sortedResults().length > 0);

  const noMatchText = createMemo(() =>
    t('No documents match "{query}"').split("{query}"),
  );

  const [batchProgress, setBatchProgress] = createSignal<{
    done: number;
    total: number;
  } | null>(null);
  const isBatchArchiving = createMemo(() => batchProgress() !== null);
  const [batchError, setBatchError] = createSignal<string | null>(null);

  const batchProgressLabel = (progress: { done: number; total: number }) =>
    t("Processing {done} of {total}…")
      .replace("{done}", String(progress.done))
      .replace("{total}", String(progress.total));

  const isFileId = (id: string) => {
    const item = [...sortedResults(), ...allDocuments()].find((d) => d.id === id);
    return item?.type === "file" || Boolean(item?.fileUrl);
  };

  const batchArchive = async (ids: string[]) => {
    setBatchError(null);
    if (ids.length === 0) return;

    const fileIds = ids.filter((id) => isFileId(id));
    const documentIds = ids.filter((id) => !isFileId(id));

    const documents = countLabel(
      lang,
      documentIds.length,
      "{count} document",
      "{count} documents",
    );
    const files = countLabel(lang, fileIds.length, "{count} file", "{count} files");
    const confirmation =
      documentIds.length === 0
        ? t("Permanently delete {files}?").replace("{files}", files)
        : fileIds.length === 0
          ? t("Archive {documents}?").replace("{documents}", documents)
          : t("Archive {documents} and permanently delete {files}?")
              .replace("{documents}", documents)
              .replace("{files}", files);

    if (!(await confirmDialog(confirmation, { tone: "danger" }))) return;

    setBatchProgress({ done: 0, total: ids.length });
    const advance = () =>
      setBatchProgress((progress) =>
        progress ? { ...progress, done: progress.done + 1 } : progress,
      );
    const failed: string[] = [];

    for (const id of documentIds) {
      try {
        await api.document.archive(props.spaceId, id);
      } catch (error) {
        console.error("Failed to archive document", id, error);
        failed.push(id);
      }
      advance();
    }

    for (const id of fileIds) {
      try {
        await api.upload.delete(props.spaceId, id);
      } catch (error) {
        console.error("Failed to delete file", id, error);
        failed.push(id);
      }
      advance();
    }

    setBatchProgress(null);

    if (failed.length > 0) {
      setBatchError(
        t("Failed to process {failed} of {items}.")
          .replace("{failed}", String(failed.length))
          .replace(
            "{items}",
            countLabel(lang, ids.length, "{count} item", "{count} items"),
          ),
      );
      return;
    }

    window.location.reload();
  };

  const batchActions = (selectedIds: Set<string>, deselectAll: () => void) => (
    <Show when={userCanEdit()}>
      <button
        type="button"
        onClick={() => {
          void batchArchive([...selectedIds]);
          deselectAll();
        }}
        disabled={isBatchArchiving()}
        class="flex h-8 items-center gap-2 rounded-control border border-line bg-surface px-3 font-medium text-ink-muted text-ui-sm transition-colors hover:border-line-strong hover:bg-surface-hover hover:text-ink disabled:cursor-not-allowed disabled:opacity-50"
      >
        <Show when={isBatchArchiving()}>
          <Icon class="h-3.5 w-3.5 animate-spin" name="spinner" />
        </Show>
        <Show when={batchProgress()} fallback={t("Archive / delete selected")}>
          {(progress) => (
            <span class="tabular-nums">{batchProgressLabel(progress())}</span>
          )}
        </Show>
      </button>
    </Show>
  );

  return (
    <div>
      {}
      <div class="sticky top-(--titlebar-height) z-10 -mx-xs mb-6 border-line border-b bg-surface-elevated/95 px-xs pt-xs pb-3 backdrop-blur-md max-md:-mt-(--safe-area-top) max-md:mb-4 max-md:pt-[calc(var(--spacing-xs)+var(--safe-area-top))] max-md:pb-2.5 lg:-mx-m lg:px-m">
        {}
        <Show when={isSearchBusy()}>
          <div class="absolute bottom-0 left-0 h-0.5 w-full animate-pulse bg-accent" />
        </Show>

        <div class="mb-3 flex gap-3 max-md:mb-0 max-md:gap-2">
          <div class="flex flex-1 items-center gap-2 rounded-control border border-line bg-surface-sunken pr-1.5 pl-4 transition-colors focus-within:border-accent focus-within:ring-2 focus-within:ring-accent/20 max-md:pl-3">
            <Icon
              class="h-5 w-5 shrink-0 text-ink-subtle max-md:h-4 max-md:w-4"
              name="search"
            />
            <div class="relative min-w-0 flex-1">
              <SearchQueryInput
                value={searchQuery()}
                segments={parsedQuery().segments}
                properties={completionProperties()}
                loadValues={loadCompletionValues}
                placeholder={t("Find anything…")}
                onInput={setSearchQuery}
                onEnter={handleSearch}
              />
            </div>
            <div class="flex shrink-0 items-center gap-1">
              <Show when={searchQuery()}>
                <IconButton icon="cancel" label={t("Clear search")} onClick={clear} />
              </Show>
              <button
                type="button"
                onClick={handleSearch}
                disabled={isSearchBusy() || !canSearch()}
                aria-label={isSearchBusy() ? t("Searching…") : t("Search")}
                class="flex h-9 w-9 items-center justify-center rounded-control bg-accent text-ink-on-accent transition-colors enabled:hover:bg-accent-hover disabled:cursor-not-allowed disabled:bg-surface-sunken disabled:text-ink-disabled max-md:h-8 max-md:w-8"
              >
                <Show
                  when={!isSearchBusy()}
                  fallback={<Icon class="h-4 w-4 animate-spin" name="spinner" />}
                >
                  <Icon class="h-4 w-4" name="search" />
                </Show>
              </button>
            </div>
          </div>

          <div class="md:hidden">
            <SearchFilters
              variant="sheet"
              spaceId={props.spaceId}
              value={activeFilters()}
              onInput={setActiveFilters}
              onSearch={handleSearch}
            />
          </div>
        </div>

        <div class="max-md:hidden">
          <SearchFilters
            spaceId={props.spaceId}
            value={activeFilters()}
            onInput={setActiveFilters}
            onSearch={handleSearch}
          />
        </div>
      </div>

      <Show when={searchError()}>
        <div class="mb-6 flex items-center gap-3 rounded-control border border-danger-line bg-danger-soft p-4 text-danger-text text-ui">
          <Icon class="h-5 w-5 shrink-0" name="alert-circle" />
          {searchError()?.message ?? t("Search failed")}
        </div>
      </Show>

      {}
      <Show when={batchProgress()}>
        {(progress) => (
          <div
            role="status"
            aria-live="polite"
            class="mb-6 flex items-center gap-3 rounded-control border border-line bg-surface-sunken p-4 text-ink-muted text-ui"
          >
            <Icon class="h-5 w-5 shrink-0 animate-spin" name="spinner" />
            <span class="tabular-nums">{batchProgressLabel(progress())}</span>
          </div>
        )}
      </Show>

      <Show when={batchError()}>
        <div class="mb-6 flex items-center gap-3 rounded-control border border-warning-line bg-warning-soft p-4 text-ui text-warning-text">
          <Icon class="h-5 w-5 shrink-0" name="alert-circle" />
          {batchError()}
        </div>
      </Show>

      <Show when={!hasSearched()}>
        <Show when={allDocuments().length > 0}>
          <DocumentGroupedList
            items={allDocuments()}
            showToolbar={false}
            emptyText={t("No documents yet")}
            batchActions={batchActions}
          />
        </Show>

        <Show when={hasMoreDocuments()}>
          <div class="mt-6 flex justify-center border-line border-t pt-6">
            <button
              type="button"
              onClick={() => fetchNextPage()}
              disabled={isFetchingNextPage()}
              class="flex items-center gap-2 rounded-control border border-line bg-surface px-5 py-2 font-medium text-ink-muted text-ui transition-colors hover:border-line-strong hover:bg-surface-hover hover:text-ink disabled:cursor-not-allowed disabled:opacity-50"
            >
              <Show when={isFetchingNextPage()}>
                <Icon class="h-4 w-4 animate-spin" name="spinner" />
              </Show>
              {isFetchingNextPage() ? t("Loading…") : t("Load more")}
            </button>
          </div>
        </Show>

        <Show when={allDocuments().length === 0 && isLoadingDocuments()}>
          <ListSkeleton rows={8} />
        </Show>

        <Show when={allDocuments().length === 0 && !isLoadingDocuments()}>
          <div class="py-12 text-center">
            <Icon class="mx-auto mb-4 h-12 w-12 text-ink-subtle" name="document" />
            <h3 class="mb-2 font-semibold text-ink text-ui-lg">
              {t("No documents yet")}
            </h3>
            <p class="text-ink-subtle text-ui">
              {t("There are no documents in this space yet")}
            </p>
          </div>
        </Show>
      </Show>

      <Show when={showResultsSkeleton() && !searchError()}>
        <ListSkeleton rows={5} />
      </Show>

      <Show when={hasSearched() && sortedResults().length > 0}>
        <div
          aria-busy={resultsAreStale()}
          class="transition-opacity duration-150"
          classList={{ "pointer-events-none opacity-40": resultsAreStale() }}
        >
          <DocumentGroupedList
            items={visibleResults() as unknown as DocumentWithProperties[]}
            showToolbar={false}
            batchActions={batchActions}
            splitAfter={
              showOtherSpaces() && !holdBackResults() ? OTHER_SPACES_SPLIT : undefined
            }
            splitContent={otherSpacesSection}
          />

          {}
          <Show when={holdBackResults()}>{otherSpacesSection()}</Show>

          {}
          <PagerCursor
            class="mt-6 pt-5"
            hasPrevPage={hasPrevSearchPage()}
            hasNextPage={hasNextSearchPage()}
            disabled={isSearchBusy() || holdBackResults()}
            onPrev={prevSearchPage}
            onNext={nextSearchPage}
          />
        </div>
      </Show>

      {}
      <Show
        when={
          hasSearched() &&
          sortedResults().length === 0 &&
          !isSearchBusy() &&
          !searchError()
        }
      >
        <div class="py-12 text-center">
          <Icon class="mx-auto mb-4 h-12 w-12 text-ink-subtle" name="search" />
          <h3 class="mb-2 font-semibold text-ink text-ui-lg">{t("No results found")}</h3>
          <p class="mb-8 text-ink-muted">
            <Show
              when={parsedQuery().text}
              fallback={<span>{t("No documents match your filters")}</span>}
            >
              <span>
                {noMatchText()[0]}
                <span class="font-semibold">{parsedQuery().text}</span>
                {noMatchText()[1]}
              </span>
            </Show>
          </p>
        </div>
      </Show>

      {}
      <Show
        when={
          hasSearched() &&
          sortedResults().length === 0 &&
          !isSearchBusy() &&
          showOtherSpaces()
        }
      >
        {otherSpacesSection()}
      </Show>
    </div>
  );
}
