import { Route, Router, useParams, useSearchParams } from "@solidjs/router";
import {
  createEffect,
  createMemo,
  createSignal,
  on,
  onCleanup,
  onMount,
  Show,
} from "solid-js";
import { isServer } from "solid-js/web";
import { api } from "#api/client.ts";
import shortcuts from "#assets/shortcuts.json";
import { islandQueryClient } from "#composeables/islandQueryClient.ts";
import { QueryClientContext } from "#composeables/query.ts";
import {
  DocumentContextContext,
  provideDocumentContext,
} from "#composeables/useDocument.ts";
import { useOrganizationTour } from "#composeables/useOrganizationTour.ts";
import { usePopoverSheets } from "#composeables/usePopoverSheets.ts";
import { SsrUrlContext } from "#composeables/useRoute.ts";
import { ActiveSpaceIdContext, useSpace } from "#composeables/useSpace.ts";
import { useDrawerReveal } from "#composeables/useSwipeDrawer.ts";
import { useSync } from "#composeables/useSync.ts";
import { useToast } from "#composeables/useToast.ts";
import { LocaleContext } from "#composeables/useTranslation.ts";
import { extensions } from "#extensions/manager.ts";
import { realtimeTopics } from "#realtime/protocol.ts";
import { Actions } from "#utils/actions.js";
import { history } from "#utils/history.ts";
import { parseSidebarWidth } from "#utils/sidebarState.ts";
import { siteUrl, spacePath } from "#utils/spaceAddress.ts";
import { AndroidAssistantLauncher } from "./AndroidAssistantLauncher.tsx";
import { CommandPalatte } from "./CommandPalatte.tsx";
import { DialogHost } from "./DialogHost.tsx";
import { DockedWindowLayout } from "./DockedWindowLayout.tsx";
import { DocumentOrganizationTour } from "./DocumentOrganizationTour.tsx";
import { DocumentPanels } from "./DocumentPanels.tsx";
import { ExtensionDraftPanels } from "./ExtensionDraftPanels.tsx";
import { ExtensionPanels } from "./ExtensionPanels.tsx";
import { MobileDock } from "./MobileDock.tsx";
import { MobileLocationRecorder } from "./MobileLocationRecorder.tsx";
import { Sidebar } from "./Sidebar.tsx";
import { ToastContainer } from "./ToastContainer.tsx";
import { BotChannelView } from "./views/BotChannelView.tsx";
import { DocumentPageView } from "./views/DocumentPageView.tsx";
import { ExtensionRouteView } from "./views/ExtensionRouteView.tsx";
import { NotFoundView } from "./views/NotFoundView.tsx";
import { SpaceHomeView } from "./views/SpaceHomeView.tsx";
import { SpaceSearchView } from "./views/SpaceSearchView.tsx";
import { SpaceSettingsView } from "./views/SpaceSettingsView.tsx";
import "#utils/insets.ts";

type InitialSpace = Record<string, unknown> & { id?: string; slug?: string };

interface Props {
  url?: string;
  initialSpace?: InitialSpace;
  initialDocument?: Record<string, unknown>;
  initialSidebarWidth?: number;
  cacheScope?: string;
  lang: string;
}

function stripRouterBase(url: string, base: string) {
  if (base === "/") return url || "/";
  const normalized = base.endsWith("/") ? base.slice(0, -1) : base;
  if (url === normalized) return "/";
  if (url.startsWith(`${normalized}/`)) return url.slice(normalized.length) || "/";
  return url || "/";
}

function DocumentRoute() {
  const params = useParams<{ documentSlug?: string }>();
  return <DocumentPageView documentSlug={params.documentSlug} />;
}

function OrganizationTour() {
  const tour = useOrganizationTour();
  return (
    <DocumentOrganizationTour
      show={tour.isShown()}
      onUpdateShow={(value) => {
        if (!value) tour.dismiss();
      }}
    />
  );
}

function NewDocumentRoute() {
  const [searchParams] = useSearchParams<{
    type?: string;
    category?: string;
    title?: string;
    parent?: string;
  }>();
  return (
    <DocumentPageView
      draftType={searchParams.type}
      draftCategory={searchParams.category}
      draftTitle={searchParams.title}
      draftParent={searchParams.parent}
    />
  );
}

export function SpaceApp(props: Props) {
  if (!isServer) {
    api.setCacheScope(props.cacheScope);
  }

  const routerBase = spacePath(props.initialSpace?.slug, "/");
  const ssrRelativeUrl = stripRouterBase(
    (props.url ?? "/").split("?")[0] || "/",
    routerBase,
  );

  const [activeSpaceId] = createSignal<string | null>(
    (props.initialSpace?.id as string | undefined) ?? null,
  );

  const queryClient = islandQueryClient();

  if (props.initialSpace) {
    queryClient.setQueryData(["wiki_spaces"], [props.initialSpace], { stale: true });
  }
  if (props.initialSpace && props.initialDocument) {
    queryClient.setQueryData(
      ["wiki_document_slug", props.initialSpace.id, props.initialDocument.slug],
      props.initialDocument,
    );
  }

  const { currentSpace, currentSpaceId, spaceNotFound } = useSpace(activeSpaceId);
  const toast = useToast();
  const initialSidebarWidth = parseSidebarWidth(props.initialSidebarWidth);
  const [hasMounted, setHasMounted] = createSignal(false);
  const drawerReveal = useDrawerReveal();
  usePopoverSheets();

  createEffect(
    on(currentSpaceId, (spaceId) => {
      if (spaceId) void api.drainOutbox(spaceId).catch(console.error);
    }),
  );

  onMount(() => {
    // Everything saves on its own; Cmd/Ctrl-S must not open the browser's "Save page".
    const ignoreSave = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
        event.preventDefault();
      }
    };
    window.addEventListener("keydown", ignoreSave, { capture: true });
    onCleanup(() => window.removeEventListener("keydown", ignoreSave, { capture: true }));
  });

  useSync(currentSpaceId, [realtimeTopics.extensions], (topics) => {
    const spaceId = currentSpaceId();
    if (!topics.includes(realtimeTopics.extensions) || !spaceId) return;
    queryClient.invalidateQueries({ queryKey: ["extensions", spaceId] });
    queryClient.invalidateQueries({ queryKey: ["extension-drafts", spaceId] });
    void extensions.refresh(spaceId).catch(console.error);
  });

  const registerShellElements = () =>
    Promise.all([
      import("#editor/elements/category-target.ts"),
      import("#editor/elements/page-target.ts"),
      import("#editor/elements/shortcut.ts"),
      import("#editor/elements/tooltip-layer.ts"),
    ]).catch(console.error);

  const registerDocumentElements = () =>
    Promise.all([
      import("#editor/document.ts"),
      import("#editor/elements/figma-embed.ts"),
      import("#editor/elements/vektor-block.ts"),
      import("#editor/elements/ticket-link.ts"),
      import("#editor/elements/user-mention.ts"),
      import("#editor/elements/cake.ts"),
    ]).catch(console.error);

  onMount(() => {
    setHasMounted(true);
    void registerShellElements();

    const idle = (
      window as unknown as {
        requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => void;
      }
    ).requestIdleCallback;
    if (idle) idle(() => void registerDocumentElements(), { timeout: 1500 });
    else setTimeout(() => void registerDocumentElements(), 200);

    navigator.serviceWorker?.register("/sw.js").catch(console.error);

    for (const [shortcut, actions] of Object.entries(shortcuts)) {
      for (const action of Array.isArray(actions) ? actions : [actions]) {
        Actions.mapShortcut(shortcut, action);
      }
    }

    void history.log(location.pathname, document.title);

    const spaceId = activeSpaceId();
    if (spaceId) extensions.init(spaceId).catch(console.error);

    let redirectingAfterRevocation = false;
    let accessRefresh = Promise.resolve();

    const handleRevocation = () => {
      if (redirectingAfterRevocation) return;
      redirectingAfterRevocation = true;
      toast.show("Your access to this space was revoked.", "error", 10_000);
      setTimeout(() => window.location.assign(siteUrl("/spaces")), 1200);
    };

    const refreshAccess = () => {
      accessRefresh = accessRefresh
        .then(async () => {
          const previousRole = currentSpace()?.userRole;
          const spaces = await api.spaces.get();
          const refreshedSpace = spaces.find((candidate) => candidate.id === spaceId);
          if (!refreshedSpace) {
            handleRevocation();
          } else if (refreshedSpace.userRole !== previousRole) {
            toast.show("Your permissions in this space changed.", "info");
          }
        })
        .catch(console.error);
    };

    const unsubscribeAccessChanges = api.subscribeToRealtimeAccessChanges((change) => {
      if (change.spaceId !== spaceId || change.scope !== "space") return;
      if (change.access === "none") handleRevocation();
      else if (change.access === "refresh") refreshAccess();
    });

    onCleanup(() => {
      unsubscribeAccessChanges();
    });
  });

  const layoutStyle = createMemo(() => ({
    "--sidebar-width": `${initialSidebarWidth}px`,
    "--inset-left": `${initialSidebarWidth}px`,
  }));

  const documentContext = provideDocumentContext(
    props.initialDocument
      ? {
          documentId: props.initialDocument.id as string | undefined,
          documentType: props.initialDocument.type as string | undefined,
        }
      : undefined,
  );

  const Shell = (shellProps: { children?: unknown }) => (
    <>
      <div
        id="root"
        class="relative mx-auto origin-top overflow-x-clip transition-colors md:transition-none"
        style={{
          ...layoutStyle(),
          background:
            drawerReveal.progress() === 0
              ? undefined
              : `color-mix(in srgb, var(--color-app) ${100 - drawerReveal.progress() * 30}%, black)`,
          transition: drawerReveal.isDragging() ? "none" : undefined,
        }}
      >
        <div
          class="main-content relative flow-root h-full min-h-screen transition-[transform,filter] max-md:bg-surface-elevated max-md:pt-(--safe-area-top) md:transition-none"
          style={{
            transform:
              drawerReveal.progress() === 0
                ? undefined
                : `scale(${1 - drawerReveal.progress() * 0.05})`,
            "transform-origin": isServer
              ? undefined
              : `50% ${window.scrollY + window.innerHeight / 2}px`,
            filter:
              drawerReveal.progress() === 0
                ? undefined
                : `brightness(${1 - drawerReveal.progress() * 0.3})`,
            "will-change":
              drawerReveal.progress() === 0 ? undefined : "transform, filter",
            transition: drawerReveal.isDragging() ? "none" : undefined,
          }}
        >
          <DockedWindowLayout />

          <Show
            when={!spaceNotFound()}
            fallback={
              <div class="flex min-h-[60vh] flex-col items-center justify-center gap-3 text-neutral-500">
                <p class="font-semibold text-2xl text-neutral-800">404</p>
                <p>Space not found.</p>
                <a href={siteUrl("/")} class="text-sm underline hover:text-neutral-800">
                  Go home
                </a>
              </div>
            }
          >
            {shellProps.children as never}
          </Show>
        </div>

        {}
        <div
          class="pointer-events-none fixed inset-x-0 top-0 z-30 h-(--safe-area-top) bg-linear-to-b from-app/90 to-app/0 md:hidden"
          style={{
            filter:
              drawerReveal.progress() === 0
                ? undefined
                : `brightness(${1 - drawerReveal.progress() * 0.3})`,
            transition: drawerReveal.isDragging() ? "none" : "filter 150ms",
          }}
        />

        <Sidebar
          initialWidth={initialSidebarWidth}
          floating={documentContext[0]().documentType === "canvas"}
        />
      </div>

      <MobileDock />

      <Show when={hasMounted()}>
        <OrganizationTour />
        <ToastContainer />
        <DialogHost />
        <AndroidAssistantLauncher />
        <MobileLocationRecorder />
        <ExtensionPanels documentId={documentContext[0]().documentId ?? null} />
        <ExtensionDraftPanels documentId={documentContext[0]().documentId ?? null} />
        <DocumentPanels />
        <CommandPalatte />
      </Show>
    </>
  );

  return (
    <LocaleContext.Provider value={props.lang}>
      <QueryClientContext.Provider value={queryClient}>
        <ActiveSpaceIdContext.Provider value={activeSpaceId}>
          <SsrUrlContext.Provider value={ssrRelativeUrl}>
            <DocumentContextContext.Provider value={documentContext}>
              <Router
                url={props.url ?? "/"}
                base={routerBase === "/" ? undefined : routerBase.replace(/\/$/, "")}
                root={Shell}
              >
                <Route path="/" component={SpaceHomeView} />
                <Route path="/search" component={SpaceSearchView} />
                <Route path="/new" component={NewDocumentRoute} />
                <Route path="/settings" component={SpaceSettingsView} />
                <Route path="/doc/*documentSlug" component={DocumentRoute} />
                <Route path="/bots/:sessionId" component={BotChannelView} />
                <Route path="/x/*extensionPath" component={ExtensionRouteView} />
                <Route path="*" component={NotFoundView} />
              </Router>
            </DocumentContextContext.Provider>
          </SsrUrlContext.Provider>
        </ActiveSpaceIdContext.Provider>
      </QueryClientContext.Provider>
    </LocaleContext.Provider>
  );
}
