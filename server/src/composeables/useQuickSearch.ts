import { useNavigate } from "@solidjs/router";
import {
  type Accessor,
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
} from "solid-js";
import { api } from "#api/client.ts";
import type { IconName } from "#components/Icon.tsx";
import { useDocumentContext } from "#composeables/useDocument.ts";
import { useDocuments } from "#composeables/useDocuments.ts";
import { useQuery } from "#composeables/query.ts";
import { useSpace } from "#composeables/useSpace.ts";
import { useLocale } from "#composeables/useTranslation.ts";
import { documentTypeIcon } from "#documents/icons.ts";
import { propertyValueToText } from "#documents/properties.ts";
import { documentTitle } from "#documents/title.ts";
import { type ActionOptions, Actions } from "#utils/actions.ts";
import { history } from "#utils/history.ts";
import { t } from "#utils/lang.ts";

type HistoryEntry = { url: string; lastVisited: number };
// biome-ignore lint/suspicious/noExplicitAny: documents are untyped at this layer.
type QuickSearchDocument = any;

export type QuickSearchResult =
  | { type: "document"; data: QuickSearchDocument; id?: undefined }
  | { type: "action"; id: string; data: ActionOptions }
  | { type: "search"; title: string; space: string; id?: undefined }
  | { type: "create"; title: string; id?: undefined };

export const PALETTE_ACTION_ID = "ui:toggle:palatte";

export const QUICK_SEARCH_ACTION_ID = "search:quick";

const MAX_DOCUMENT_RESULTS = 50;
const SERVER_SEARCH_DEBOUNCE_MS = 200;
const SERVER_SEARCH_LIMIT = 10;

const RESULT_ICONS: Record<Exclude<QuickSearchResult["type"], "document">, IconName> = {
  action: "bolt",
  search: "search",
  create: "new-document",
};

export function quickSearchSectionLabel(
  type: QuickSearchResult["type"],
  lang: string,
): string {
  if (type === "document") return t("Documents", lang);
  if (type === "action") return t("Actions", lang);
  if (type === "search") return t("Search", lang);
  return t("Create", lang);
}

export function quickSearchResultIcon(result: QuickSearchResult): IconName {
  if (result.type === "document") return documentTypeIcon(result.data.type);
  if (result.type === "action" && result.data.extension) return "extension";
  return RESULT_ICONS[result.type];
}

export function quickSearchResultLabel(result: QuickSearchResult, lang: string): string {
  if (result.type === "document") return documentTitle(result.data, lang);
  if (result.type === "action") return result.data.title || result.id;
  if (result.type === "search")
    return t('Search "{query}" in {space}', lang)
      .replace("{query}", result.title)
      .replace("{space}", result.space);
  return t('Create Document with title "{title}"', lang).replace("{title}", result.title);
}

export function quickSearchResultDescription(
  result: QuickSearchResult,
  lang: string,
): string | undefined {
  if (result.type === "action") return result.data.description;
  if (result.type === "search") return t("Search the full text of every document", lang);
  if (result.type === "create") return t("Open a new document with this title", lang);
  return undefined;
}

interface Options {
  query: Accessor<string>;
  active: Accessor<boolean>;
}

export function useQuickSearch(options: Options) {
  const lang = useLocale();
  const navigate = useNavigate();
  const { documents } = useDocuments();
  const { documentContext } = useDocumentContext();
  const { currentSpace } = useSpace();

  const [historyEntries, setHistoryEntries] = createSignal<HistoryEntry[]>([]);

  const lastVisitedByUrl = createMemo(
    () => new Map(historyEntries().map((entry) => [entry.url, entry.lastVisited])),
  );

  const lastVisited = (doc: QuickSearchDocument) =>
    lastVisitedByUrl().get(`/doc/${doc.slug}`) ?? null;

  const typedQuery = createMemo(() => options.query().trim());

  const localDocuments = createMemo<QuickSearchDocument[]>(() => {
    const query = typedQuery().toLowerCase();
    const docs: QuickSearchDocument[] = documents();
    if (!query) return docs;
    return docs.filter((doc: QuickSearchDocument) => {
      const titleValue = doc.properties?.title;
      const title = titleValue
        ? propertyValueToText(titleValue).toLowerCase()
        : "untitled";
      return title.includes(query) || (doc.slug?.toLowerCase() || "").includes(query);
    });
  });

  const [serverQuery, setServerQuery] = createSignal("");
  createEffect(() => {
    const wanted =
      options.active() && typedQuery() && localDocuments().length === 0
        ? typedQuery()
        : "";
    if (!wanted) {
      setServerQuery("");
      return;
    }
    const timer = setTimeout(() => setServerQuery(wanted), SERVER_SEARCH_DEBOUNCE_MS);
    onCleanup(() => clearTimeout(timer));
  });

  const { data: serverResults } = useQuery({
    queryKey: createMemo(() => ["quick_search", currentSpace()?.id, serverQuery()]),
    queryFn: async (): Promise<QuickSearchDocument[]> => {
      const space = currentSpace();
      if (!space) return [];
      const response = await api.search.get(space.id, {
        q: serverQuery(),
        limit: SERVER_SEARCH_LIMIT,
      });
      return response.results.filter((result) => !result.fileUrl);
    },
    enabled: createMemo(() => !!serverQuery() && !!currentSpace()),
  });

  const results = createMemo<QuickSearchResult[]>((previous) => {
    if (!options.active()) return previous;

    const typed = typedQuery();
    const query = typed.toLowerCase();
    const results: QuickSearchResult[] = [];

    const docs: QuickSearchDocument[] =
      localDocuments().length > 0 || !serverQuery() || serverQuery() !== typed
        ? localDocuments()
        : (serverResults() ?? []);

    const visited = lastVisitedByUrl();
    const sorted = [...docs].sort((a: QuickSearchDocument, b: QuickSearchDocument) => {
      const aVisited = visited.get(`/doc/${a.slug}`);
      const bVisited = visited.get(`/doc/${b.slug}`);
      if (aVisited !== undefined && bVisited !== undefined) return bVisited - aVisited;
      if (aVisited !== undefined) return -1;
      if (bVisited !== undefined) return 1;
      return 0;
    });

    for (const doc of sorted.slice(0, MAX_DOCUMENT_RESULTS))
      results.push({ type: "document", data: doc });

    for (const [id, action] of Actions.entries()) {
      if (id === PALETTE_ACTION_ID || id === QUICK_SEARCH_ACTION_ID) continue;
      if (!query || Actions.rank(id, query) > 0) {
        results.push({ type: "action", id, data: action });
      }
    }

    const space = currentSpace();
    if (typed && space) {
      results.push({ type: "search", title: typed, space: space.name || "this space" });
    }

    if (typed && space) results.push({ type: "create", title: typed });

    return results;
  }, []);

  const sectionStarts = createMemo(() => {
    const starts = new Map<QuickSearchResult["type"], number>();
    results().forEach((result, index) => {
      if (!starts.has(result.type)) starts.set(result.type, index);
    });
    return starts;
  });

  async function loadHistory() {
    try {
      setHistoryEntries((await history.getAll()) as HistoryEntry[]);
    } catch (error) {
      console.error("Failed to load history:", error);
      setHistoryEntries([]);
    }
  }

  async function openDocument(doc: QuickSearchDocument) {
    if (!doc?.slug) return;
    const url = `/doc/${doc.slug}`;
    try {
      await history.log(url, documentTitle(doc, lang));
    } catch (error) {
      console.error("Failed to log history:", error);
    }
    if (url.startsWith("/") && !url.startsWith("//")) navigate(url);
    else window.location.href = url;
  }

  function createDocumentWithTitle(title: string) {
    const query = new URLSearchParams({ title });
    const parentId = documentContext().documentId;
    if (parentId) query.set("parent", parentId);
    navigate(`/new?${query.toString()}`);
  }

  function searchSpace(query: string) {
    const trimmed = query.trim();
    navigate(trimmed ? `/search?q=${encodeURIComponent(trimmed)}` : "/search");
  }

  function runResult(result: QuickSearchResult) {
    if (result.type === "document") void openDocument(result.data);
    else if (result.type === "action") Actions.run(result.id);
    else if (result.type === "search") searchSpace(result.title);
    else createDocumentWithTitle(result.title);
  }

  return { results, sectionStarts, lastVisited, loadHistory, runResult, searchSpace };
}

let inlineQuickSearch: (() => boolean) | null = null;

export function registerInlineQuickSearch(focus: () => boolean): () => void {
  inlineQuickSearch = focus;
  return () => {
    if (inlineQuickSearch === focus) inlineQuickSearch = null;
  };
}

export function focusInlineQuickSearch(): boolean {
  return inlineQuickSearch?.() ?? false;
}
