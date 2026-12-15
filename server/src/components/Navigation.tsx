import { useNavigate } from "@solidjs/router";
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  on,
  onCleanup,
  onMount,
  Show,
} from "solid-js";
import { cn } from "#utils/cn.ts";
import { canAccessSettings, canEdit, isOwner } from "#acl/permissions.ts";
import {
  useAgentRunnerTargets,
  useBotActions,
  useBotChannels,
} from "#composeables/useBotChannels.ts";
import { confirmDialog } from "#composeables/useDialogs.ts";
import { usePinnedSpaces } from "#composeables/usePinnedSpaces.ts";
import { useRoute } from "#composeables/useRoute.ts";
import {
  PALETTE_ACTION_ID,
  type QuickSearchResult,
  registerInlineQuickSearch,
  useQuickSearch,
} from "#composeables/useQuickSearch.ts";
import { type Space as ApiSpace, useSpace } from "#composeables/useSpace.ts";
import { useSpaceSettingsActions } from "#composeables/useSpaceSettingsActions.ts";
import { extensions } from "#extensions/manager.ts";
import { Actions } from "#utils/actions.ts";
import { spaceSelectorSlots } from "#utils/pinnedSpaces.ts";
import { spacePath } from "#utils/utils.ts";
import {
  type MobileHosts,
  mobileHosts,
  openMobileHostPicker,
  switchMobileHost,
} from "#utils/nativeApp.ts";
import { BotChannelList } from "./BotChannelList.tsx";
import { BotEditorDialog } from "./BotEditorDialog.tsx";
import { Button } from "./Button.tsx";
import { CreateSpaceDialog } from "./CreateSpaceDialog.tsx";
import { DocumentTree, type DocumentTreeHandle } from "./DocumentTree.tsx";
import { Icon } from "./Icon.tsx";
import { MenuLink } from "./MenuLink.tsx";
import { PinnedDocuments } from "./PinnedDocuments.tsx";
import { QuickSearchResults } from "./QuickSearchResults.tsx";
import { SectionLabel } from "./SectionLabel.tsx";
import { SpaceSelector } from "./SpaceSelector.tsx";
import { UserProfile } from "./UserProfile.tsx";
import { useToast } from "#composeables/useToast.ts";
import { useTranslation } from "#composeables/useTranslation.ts";

export function Navigation(props: {
  collapsed?: boolean;
  onToggleCollapse?: () => void;
}) {
  const t = useTranslation();

  const navigate = useNavigate();
  const [documentTree, setDocumentTree] = createSignal<DocumentTreeHandle | null>(null);
  const { pathname, documentSlug } = useRoute();
  const {
    currentSpace,
    spaces,
    createSpace,
    leaveSpace,
    canCreateSpace,
    isLoading: spaceIsLoading,
  } = useSpace();
  const { pinnedSpaceIds } = usePinnedSpaces();

  const [showCreateDialog, setShowCreateDialog] = createSignal(false);
  const [extensionMenuLinks, setExtensionMenuLinks] = createSignal<
    Array<{ extensionId: string; route: string; title: string; icon?: string }>
  >([]);

  const activeRoute = createMemo(() => {
    const path = pathname().replace(/\/+$/, "");
    if (path.includes("/x/")) {
      const match = path.match(/\/x\/(.+)/);
      return match ? `x/${match[1]}` : "";
    }
    if (path.includes("/settings")) return "settings";
    const bot = path.match(/\/bots\/([^/]+)/);
    if (bot) return `bots/${bot[1]}`;
    if (path === "" || path === spacePath(currentSpace()?.slug, "").replace(/\/+$/, "")) {
      return "home";
    }
    return "";
  });

  const isLoading = createMemo(() => !pathname() || spaceIsLoading());

  const uiSpaces = createMemo(() =>
    (spaces() ?? []).map((space: ApiSpace) => ({
      id: space.id,
      name: space.name,
      members: space.memberCount,
      color: space.preferences?.brandColor,
      logoSvg: space.preferences?.logoSvg,
      pinned: pinnedSpaceIds().has(space.id),
    })),
  );

  const selectorSpaces = createMemo(() =>
    spaceSelectorSlots(uiSpaces(), pinnedSpaceIds()),
  );

  const currentUiSpace = createMemo(
    () => uiSpaces().find((space) => space.id === currentSpace()?.id) ?? null,
  );

  const userCanAccessSettings = createMemo(
    () => !isLoading() && canAccessSettings(currentSpace()?.userRole),
  );

  const botChannels = useBotChannels();
  const botActions = useBotActions();
  const [showBotEditor, setShowBotEditor] = createSignal(false);
  const targets = useAgentRunnerTargets(showBotEditor);

  const userCanLeaveSpace = createMemo(() => {
    const space = currentSpace();
    return !isLoading() && !!space && !isOwner(space.userRole) && !space.adminAccess;
  });

  async function handleLeaveSpace() {
    const space = currentSpace();
    if (!space) return;
    if (
      !(await confirmDialog(
        t("Leave {name}? You will lose access until someone invites you again.").replace(
          "{name}",
          space.name,
        ),
        { tone: "danger", confirmLabel: t("Leave space") },
      ))
    )
      return;

    try {
      await leaveSpace(space.id);
      window.location.href = "/spaces";
    } catch (error) {
      useToast().error(
        error instanceof Error ? error.message : t("Failed to leave space"),
      );
    }
  }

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

  function updateExtensionMenuLinks() {
    setExtensionMenuLinks(extensions.getMenuLinks());
  }

  // The Android app's servers. Only the client can see the app, so they arrive after mount.
  const [hosts, setHosts] = createSignal<MobileHosts>();
  const selectorHosts = () => {
    const known = hosts();
    return known?.hosts.map((url) => ({
      url,
      label: new URL(url).host,
      current: url === known.current,
    }));
  };

  onMount(() => {
    setHosts(mobileHosts());
    updateExtensionMenuLinks();
    window.addEventListener("extensions:loaded", updateExtensionMenuLinks);
    onCleanup(() =>
      window.removeEventListener("extensions:loaded", updateExtensionMenuLinks),
    );
  });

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
        class="sticky top-0 z-10 flex-none rounded-t-panel px-2 pt-2 pb-1"
        classList={{ hidden: documentTree()?.isCategoryPushed === true }}
      >
        <CreateSpaceDialog
          show={showCreateDialog()}
          onUpdateShow={setShowCreateDialog}
          onCreate={async (data) => {
            const newSpace = await createSpace(data.name, data.slug, {
              brandColor: data.brandColor,
              logoSvg: data.logoSvg,
            });
            window.location.href = `/${newSpace.slug}/`;
          }}
        />
        <SpaceSelector
          spaces={selectorSpaces()}
          current={currentUiSpace()}
          allSpacesHref="/spaces"
          canCreateSpaces={canCreateSpace() === true}
          canLeave={userCanLeaveSpace()}
          loading={isLoading()}
          onSelect={(space) => {
            const full = spaces()?.find((s: ApiSpace) => s.id === space.id);
            if (full) window.location.href = `/${full.slug}/`;
          }}
          onCreate={() => setShowCreateDialog(true)}
          onLeave={() => void handleLeaveSpace()}
          hosts={selectorHosts()}
          onSelectHost={switchMobileHost}
          onAddHost={openMobileHostPicker}
        />
      </div>

      <div class="grid flex-none gap-0.5 px-2 py-2">
        {}
        <button
          type="button"
          class="button-with-icon sidebar-row-pad sidebar-rail-fade col-start-1 row-start-1 flex min-h-[var(--sidebar-row-height,36px)] w-[var(--sidebar-row-width,100%)] mx-auto max-md:hidden cursor-pointer items-center justify-start rounded-control border border-line bg-surface-sunken text-left text-ink-subtle text-ui transition-colors hover:bg-surface-hover hover:text-ink-muted [&_.svg-icon]:h-[var(--sidebar-icon-size,1rem)] [&_.svg-icon]:w-[var(--sidebar-icon-size,1rem)]"
          title={t("Quick Search")}
          onClick={() => Actions.run(PALETTE_ACTION_ID)}
        >
          <Icon name="search" />
        </button>

        <label class="button-with-icon sidebar-row-pad sidebar-expanded-fade col-start-1 row-start-1 flex min-h-[var(--sidebar-row-height,36px)] w-[var(--sidebar-row-width,100%)] mx-auto max-md:w-full max-md:min-h-11 cursor-text items-center gap-2.5 rounded-control border border-line bg-surface-sunken text-ink-subtle text-ui transition-colors hover:border-line-strong focus-within:border-accent focus-within:bg-surface focus-within:ring-2 focus-within:ring-accent/15">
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

      <div class="sidebar-scroll min-w-[60px] flex-1 overflow-y-auto overflow-x-hidden overscroll-contain">
        <Show when={isSearching()}>
          <div ref={searchResults} class="@max-rail:hidden px-3xs pt-3xs pb-s">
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
            isSearching() && "hidden @max-rail:flex",
          )}
        >
          <div
            class="contents"
            classList={{ hidden: documentTree()?.isCategoryPushed === true }}
          >
            <div class="sidebar-group-pad flex flex-none flex-col gap-0.5 px-2">
              <MenuLink
                icon="home"
                text={t("Activity")}
                href={spacePath(currentSpace()?.slug, "/")}
                isActive={activeRoute() === "home"}
              />
              <Show when={userCanAccessSettings()}>
                <MenuLink
                  icon="settings"
                  text={t("Settings")}
                  href={spacePath(currentSpace()?.slug, "/settings")}
                  isActive={activeRoute() === "settings"}
                />
              </Show>
            </div>

            <Show when={extensionMenuLinks().length > 0 && !isLoading()}>
              <div class="flex flex-none flex-col gap-0.5 px-2">
                <For each={extensionMenuLinks()}>
                  {(link) => (
                    <MenuLink
                      icon="extension"
                      iconSvg={link.icon}
                      text={link.title}
                      href={spacePath(currentSpace()?.slug, `/x/${link.route}`)}
                      isActive={activeRoute() === `x/${link.route}`}
                    />
                  )}
                </For>
              </div>
            </Show>

            <BotChannelList
              channels={botChannels() ?? []}
              activeId={activeRoute().startsWith("bots/") ? activeRoute().slice(5) : null}
              hrefOf={(id) => spacePath(currentSpace()?.slug, `/bots/${id}`)}
              canCreate={!isLoading() && canEdit(currentSpace()?.userRole)}
              onCreate={() => setShowBotEditor(true)}
            />
            <BotEditorDialog
              show={showBotEditor()}
              onUpdateShow={setShowBotEditor}
              targets={targets() ?? []}
              onSave={async (draft) =>
                navigate(`/bots/${await botActions.create(draft)}`)
              }
            />

            <PinnedDocuments />
          </div>

          <div class="sidebar-categories px-2">
            {}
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
              {}
              <div class="flex flex-col">
                <SectionLabel text={t("Categories")} />
              </div>
            </Show>
            <DocumentTree ref={setDocumentTree} />
          </div>
        </nav>
      </div>

      <div class="relative flex flex-none items-center gap-1 border-line px-2 py-2 max-md:border-t @max-rail:flex-col @max-rail:items-center @max-rail:gap-0.5">
        <UserProfile />
        <Show when={props.onToggleCollapse}>
          <button
            type="button"
            class="ml-auto hidden h-8 w-8 shrink-0 items-center justify-center rounded-control text-ink-subtle transition-colors hover:bg-surface-hover hover:text-ink md:inline-flex @max-rail:ml-0"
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
