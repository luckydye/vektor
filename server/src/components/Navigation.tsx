import { useNavigate } from "@solidjs/router";
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  Match,
  on,
  onCleanup,
  Show,
  Switch,
} from "solid-js";
import { canAccessSettings, canEdit } from "#acl/permissions.ts";
import {
  useBotActions,
  useBotChannels,
  useBotOrder,
} from "#composeables/useBotChannels.ts";
import { useDraftPanels } from "#composeables/useDraftPanels.ts";
import { useExtensionDrafts } from "#composeables/useExtensionDrafts.ts";
import {
  PALETTE_ACTION_ID,
  type QuickSearchResult,
  registerInlineQuickSearch,
  useQuickSearch,
} from "#composeables/useQuickSearch.ts";
import { useRoute } from "#composeables/useRoute.ts";
import { useSpace } from "#composeables/useSpace.ts";
import { useSpaceLayout } from "#composeables/useSpaceLayout.ts";
import { useSpaceSettingsActions } from "#composeables/useSpaceSettingsActions.ts";
import { useTranslation } from "#composeables/useTranslation.ts";
import { Actions } from "#utils/actions.ts";
import { cn } from "#utils/cn.ts";
import { spacePath } from "#utils/spaceAddress.ts";
import { BotChannelList } from "./BotChannelList.tsx";
import { BotEditorDialog } from "./BotEditorDialog.tsx";
import { Button } from "./Button.tsx";
import { DocumentTree, type DocumentTreeHandle } from "./DocumentTree.tsx";
import { Icon } from "./Icon.tsx";
import { MenuLink } from "./MenuLink.tsx";
import { PinnedDocuments } from "./PinnedDocuments.tsx";
import { QuickSearchResults } from "./QuickSearchResults.tsx";
import { SectionLabel } from "./SectionLabel.tsx";
import { SpaceSwitcher } from "./SpaceSwitcher.tsx";
import { UserProfile } from "./UserProfile.tsx";

export function Navigation(props: {
  collapsed?: boolean;
  onToggleCollapse?: () => void;
}) {
  const t = useTranslation();

  const navigate = useNavigate();
  const [documentTree, setDocumentTree] = createSignal<DocumentTreeHandle | null>(null);
  const { pathname, documentSlug } = useRoute();
  const { currentSpace, isLoading: spaceIsLoading } = useSpace();

  const layout = useSpaceLayout();
  const drafts = useExtensionDrafts();
  const { isOpen: isDraftOpen, toggle: toggleDraft } = useDraftPanels();
  const visibleApps = createMemo(() =>
    layout
      .sidebarApps()
      .filter(
        ({ id }) =>
          !layout.sidebar().hiddenApps.includes(id) &&
          !(layout.homeAvailable() && layout.homeApp()?.id === id),
      ),
  );
  const visibleSections = createMemo(() =>
    layout
      .sidebar()
      .sections.filter((id) => !layout.sidebar().hiddenSections.includes(id)),
  );
  createEffect(() => {
    if (!visibleSections().includes("categories")) setDocumentTree(null);
  });

  const activeRoute = createMemo(() => {
    const path = pathname().replace(/\/+$/, "");
    if (path.includes("/x/")) {
      const match = path.match(/\/x\/(.+)/);
      return match ? `x/${match[1]}` : "";
    }
    if (path.includes("/settings")) return "settings";
    if (path.endsWith("/search")) return "search";
    const bot = path.match(/\/bots\/([^/]+)/);
    if (bot) return `bots/${bot[1]}`;
    if (path === "" || path === spacePath(currentSpace()?.slug, "").replace(/\/+$/, "")) {
      return "home";
    }
    return "";
  });

  const isLoading = createMemo(() => !pathname() || spaceIsLoading());

  const userCanAccessSettings = createMemo(
    () => !isLoading() && canAccessSettings(currentSpace()?.userRole),
  );

  const botChannels = useBotChannels();
  const botActions = useBotActions();
  const botOrder = useBotOrder();
  const orderedBotChannels = createMemo(() => botOrder.sortChannels(botChannels() ?? []));
  const [showBotEditor, setShowBotEditor] = createSignal(false);

  const [searchQuery, setSearchQuery] = createSignal("");
  const [selectedResult, setSelectedResult] = createSignal(0);
  const [isSearchFocused, setIsSearchFocused] = createSignal(false);
  const isSearching = createMemo(() => searchQuery().trim() !== "");
  const quickSearch = useQuickSearch({ query: searchQuery, active: isSearching });
  let searchInput: HTMLInputElement | undefined;
  let searchResults: HTMLDivElement | undefined;

  createEffect(on(searchQuery, () => setSelectedResult(0), { defer: true }));

  function clearSearch() {
    setSearchQuery("");
  }

  function runSearchResult(result: QuickSearchResult, index: number) {
    setSelectedResult(index);
    quickSearch.runResult(result);
    if (result.type !== "document") {
      clearSearch();
      searchInput?.blur();
    }
  }

  function moveSelection(step: number) {
    const last = quickSearch.results().length - 1;
    setSelectedResult((index) => Math.max(0, Math.min(last, index + step)));
    searchResults
      ?.querySelector(`[data-result-index="${selectedResult()}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }

  function handleSearchKeydown(event: KeyboardEvent) {
    if (event.key === "Escape") {
      event.preventDefault();
      if (searchQuery()) clearSearch();
      else searchInput?.blur();
    } else if (!isSearching()) {
      return;
    } else if (event.key === "ArrowDown") {
      event.preventDefault();
      moveSelection(1);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      moveSelection(-1);
    } else if (event.key === "Enter") {
      event.preventDefault();
      const result = quickSearch.results()[selectedResult()];
      if (result) runSearchResult(result, selectedResult());
    }
  }

  onCleanup(
    registerInlineQuickSearch(() => {
      if (!searchInput || searchInput.getClientRects().length === 0) return false;
      searchInput.focus();
      searchInput.select();
      return true;
    }),
  );

  Actions.register("document:create", {
    title: t("Create Document"),
    description: t("Create a new document"),
    run: async () => {
      if (currentSpace()) navigate("/new");
    },
  });

  Actions.register("bot:create", {
    title: t("Create bot"),
    description: t("Add a bot with its own channel to this space"),
    run: async () => {
      if (canEdit(currentSpace()?.userRole)) setShowBotEditor(true);
    },
  });

  Actions.register("find:open", {
    title: t("Find"),
    description: t("Open find document dialog"),
    run: async () => {
      if (currentSpace()) navigate("/search");
    },
  });

  Actions.mapShortcut("mod-shift-f", "find:open");

  useSpaceSettingsActions();

  return (
    <div class="z-1 flex h-full flex-col">
      {}
      <div
        class="sticky top-0 z-10 flex-none rounded-t-panel px-2 pt-2 pb-1 max-md:hidden"
        classList={{ hidden: documentTree()?.isCategoryPushed === true }}
      >
        <SpaceSwitcher />
      </div>

      <div
        class="grid flex-none gap-0.5 px-2 py-2 max-md:hidden"
        classList={{ hidden: documentTree()?.isCategoryPushed === true }}
      >
        {}
        <button
          type="button"
          class="button-with-icon sidebar-row-pad-bordered sidebar-rail-fade col-start-1 row-start-1 mx-auto flex min-h-[var(--sidebar-row-height,36px)] w-[var(--sidebar-row-width,100%)] cursor-pointer items-center justify-start rounded-control border border-line bg-surface-sunken text-left text-ink-subtle text-ui transition-colors hover:bg-surface-hover hover:text-ink-muted max-md:hidden [&_.svg-icon]:h-[var(--sidebar-icon-size,1rem)] [&_.svg-icon]:w-[var(--sidebar-icon-size,1rem)]"
          title={t("Quick Search")}
          onClick={() => Actions.run(PALETTE_ACTION_ID)}
        >
          <Icon name="search" />
        </button>

        <label class="button-with-icon sidebar-row-pad-bordered sidebar-expanded-fade col-start-1 row-start-1 mx-auto flex min-h-[var(--sidebar-row-height,36px)] w-[var(--sidebar-row-width,100%)] cursor-text items-center gap-2.5 rounded-control border border-line bg-surface-sunken text-ink-subtle text-ui transition-colors focus-within:border-accent focus-within:bg-surface focus-within:ring-2 focus-within:ring-accent/15 hover:border-line-strong max-md:min-h-11 max-md:w-full">
          <Icon name="search" />
          <input
            ref={searchInput}
            type="text"
            value={searchQuery()}
            onInput={(event) => setSearchQuery(event.currentTarget.value)}
            onFocus={() => {
              setIsSearchFocused(true);
              void quickSearch.loadHistory();
            }}
            onBlur={() => setIsSearchFocused(false)}
            onKeyDown={handleSearchKeydown}
            placeholder={t("Quick Search")}
            aria-label={t("Quick Search")}
            autocomplete="off"
            spellcheck={false}
            class="min-w-0 flex-1 bg-transparent text-ink outline-none placeholder:text-ink-subtle"
          />
          <Show
            when={searchQuery()}
            fallback={<a-shortcut class="flex-none" data-shortcut="mod-k" />}
          >
            <button
              type="button"
              class="flex flex-none items-center rounded-sm p-0.5 text-ink-subtle hover:bg-surface-active hover:text-ink"
              title={t("Clear search")}
              aria-label={t("Clear search")}
              onClick={() => {
                clearSearch();
                searchInput?.focus();
              }}
            >
              <Icon class="h-3.5 w-3.5" name="cancel" />
            </button>
          </Show>
        </label>
      </div>

      <div class="sidebar-scroll min-w-[60px] flex-1 overflow-y-auto overflow-x-hidden overscroll-contain max-md:pt-2 max-md:pb-[var(--mobile-dock-space)]">
        <Show when={isSearching()}>
          <div ref={searchResults} class="@max-rail:hidden px-2 pt-1 pb-4">
            <QuickSearchResults
              results={quickSearch.results()}
              sectionStarts={quickSearch.sectionStarts()}
              selectedIndex={isSearchFocused() ? selectedResult() : -1}
              activeDocumentSlug={documentSlug()}
              onRun={runSearchResult}
            />
          </div>
        </Show>

        {}
        <nav
          class={cn(
            "sidebar-nav-gap flex flex-col",
            documentTree()?.categoryViewDirection !== "idle" && "category-sheet-view",
            isSearching() && "@max-rail:flex hidden",
          )}
          data-direction={
            documentTree()?.categoryViewDirection === "idle"
              ? undefined
              : documentTree()?.categoryViewDirection
          }
        >
          <div
            class="contents"
            classList={{ hidden: documentTree()?.isCategoryPushed === true }}
          >
            <div class="sidebar-group-pad flex flex-none flex-col gap-0.5 px-2 max-md:mt-4 max-md:px-4">
              <MenuLink
                icon="home"
                text={t(layout.homeApp() ? "Home" : "Activity")}
                href={spacePath(currentSpace()?.slug, "/")}
                isActive={activeRoute() === "home"}
              />
              <MenuLink
                class="md:hidden"
                icon="search"
                text={t("Search")}
                href={spacePath(currentSpace()?.slug, "/search")}
                isActive={activeRoute() === "search"}
              />
              <Show when={userCanAccessSettings()}>
                <MenuLink
                  class="max-md:hidden"
                  icon="settings"
                  text={t("Settings")}
                  href={spacePath(currentSpace()?.slug, "/settings")}
                  isActive={activeRoute() === "settings"}
                />
              </Show>
            </div>

            <BotEditorDialog
              show={showBotEditor()}
              onUpdateShow={setShowBotEditor}
              onSave={async (draft) =>
                navigate(`/bots/${await botActions.create(draft)}`)
              }
            />
          </div>

          <For each={visibleSections()}>
            {(section) => (
              <div
                class={
                  section !== "categories" && documentTree()?.isCategoryPushed
                    ? "hidden"
                    : "contents"
                }
              >
                <Switch>
                  <Match when={section === "apps"}>
                    <Show
                      when={visibleApps().length + drafts().length > 0 && !isLoading()}
                    >
                      <div class="flex-none px-2 max-md:px-4">
                        <div class="sidebar-card flex flex-col gap-0.5">
                          <For each={visibleApps()}>
                            {(app) => (
                              <MenuLink
                                icon="extension"
                                iconSvg={app.route.menuItem?.icon}
                                text={app.title}
                                href={spacePath(
                                  currentSpace()?.slug,
                                  `/x/${app.route.path}`,
                                )}
                                isActive={activeRoute() === `x/${app.route.path}`}
                              />
                            )}
                          </For>
                          <For each={drafts()}>
                            {(draft) => (
                              <MenuLink
                                icon="extension"
                                text={draft.name}
                                isOpen={isDraftOpen(draft.id)}
                                onClick={() => toggleDraft(draft.id)}
                              >
                                <span class="sidebar-label-fade shrink-0 rounded-pill bg-accent-soft px-1.5 py-0.5 font-medium text-accent-text text-ui-xs">
                                  {t("Draft")}
                                </span>
                              </MenuLink>
                            )}
                          </For>
                        </div>
                      </div>
                    </Show>
                  </Match>
                  <Match when={section === "bots"}>
                    <BotChannelList
                      channels={orderedBotChannels()}
                      activeId={
                        activeRoute().startsWith("bots/") ? activeRoute().slice(5) : null
                      }
                      hrefOf={(id) => spacePath(currentSpace()?.slug, `/bots/${id}`)}
                      canCreate={!isLoading() && canEdit(currentSpace()?.userRole)}
                      onCreate={() => setShowBotEditor(true)}
                      onReorder={(botId, targetBotId, placement) =>
                        botOrder.reorder(
                          botChannels() ?? [],
                          botId,
                          targetBotId,
                          placement,
                        )
                      }
                    />
                  </Match>
                  <Match when={section === "pinned"}>
                    <PinnedDocuments />
                  </Match>
                  <Match when={section === "categories"}>
                    <div class="sidebar-categories px-2 max-md:px-4">
                      <Show when={documentTree()?.isEditMode}>
                        <div class="mb-1 flex min-h-[20px] items-center justify-between gap-3xs px-2">
                          <span class="truncate text-ink-subtle text-ui-xs">
                            {t("Drag to reorder")}
                          </span>
                          <Button
                            variant="ghost"
                            size="small"
                            text={t("Done")}
                            ariaLabel={t("Done rearranging")}
                            onClick={() => documentTree()?.toggleEditMode()}
                          />
                        </div>
                      </Show>

                      <Show when={!documentTree()?.isCategoryPushed}>
                        <div class="flex flex-col">
                          <SectionLabel text={t("Categories")} />
                        </div>
                      </Show>
                      <DocumentTree ref={setDocumentTree} />
                    </div>
                  </Match>
                </Switch>
              </div>
            )}
          </For>
        </nav>
      </div>

      <div class="relative flex flex-none @max-rail:flex-col @max-rail:items-center items-center @max-rail:gap-0.5 gap-1 border-line px-2 py-2 max-md:hidden">
        <UserProfile />
        <Show when={props.onToggleCollapse}>
          <button
            type="button"
            class="@max-rail:ml-0 ml-auto hidden h-8 w-8 shrink-0 items-center justify-center rounded-control text-ink-subtle transition-colors hover:bg-surface-hover hover:text-ink md:inline-flex"
            title={props.collapsed ? t("Expand sidebar") : t("Collapse sidebar")}
            aria-label={props.collapsed ? t("Expand sidebar") : t("Collapse sidebar")}
            onClick={() => props.onToggleCollapse?.()}
          >
            <Icon
              name="collapse-sidebar"
              class={cn(
                "h-[var(--sidebar-toggle-icon-size,1rem)] w-[var(--sidebar-toggle-icon-size,1rem)]",
                props.collapsed && "rotate-180",
              )}
            />
          </button>
        </Show>
      </div>
    </div>
  );
}
