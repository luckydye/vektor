import { createMemo, createSignal, For, Show } from "solid-js";
import { isServer } from "solid-js/web";
import { api, type InstanceUser } from "#api/client.ts";
import { islandQueryClient } from "#composeables/islandQueryClient.ts";
import { QueryClientContext } from "#composeables/query.ts";
import { confirmDialog } from "#composeables/useDialogs.ts";
import { useInstanceUsers } from "#composeables/useInstanceUsers.ts";
import { usePinnedSpaces } from "#composeables/usePinnedSpaces.ts";
import { usePopoverSheets } from "#composeables/usePopoverSheets.ts";
import { type Space as ApiSpace, useSpace } from "#composeables/useSpace.ts";
import { useToast } from "#composeables/useToast.ts";
import {
  LocaleContext,
  useLocale,
  useTranslation,
} from "#composeables/useTranslation.ts";
import { formatAbsoluteDate } from "#utils/dateFormat.ts";
import { MIN_SIDEBAR_WIDTH } from "#utils/sidebarState.ts";
import { spaceUrl } from "#utils/spaceAddress.ts";
import { AndroidAssistantLauncher } from "./AndroidAssistantLauncher.tsx";
import { CreateSpaceDialog } from "./CreateSpaceDialog.tsx";
import { DeleteSpaceDialog } from "./DeleteSpaceDialog.tsx";
import { DialogHost } from "./DialogHost.tsx";
import { Icon, type IconName } from "./Icon.tsx";
import { ReceivedInvitations } from "./ReceivedInvitations.tsx";
import { type OverviewSpace, SpacesOverview } from "./SpacesOverview.tsx";
import { SpacesStart } from "./SpacesStart.tsx";
import { ToastContainer } from "./ToastContainer.tsx";
import { UserProfile } from "./UserProfile.tsx";
import { UsersOverview } from "./UsersOverview.tsx";

type SpacesTab = "spaces" | "users";

interface RailTab {
  id: SpacesTab;
  label: string;
  icon: IconName;
}

interface Props {
  cacheScope?: string;
  lang: string;
  initialTab?: SpacesTab;
  /** Whether the page opens with the dialog for a new space. */
  creating?: boolean;
  /** Set on an instance without the overview, which only gets people into a space. */
  start?: { spaceSlug: string | null };
}

function SpacesRail(props: {
  tabs: RailTab[];
  activeTab: SpacesTab;
  onSelect: (tab: SpacesTab) => void;
}) {
  return (
    <div
      class="sidebar sticky top-0 flex h-screen w-(--rail-width) flex-none p-2 max-md:h-auto max-md:w-full max-md:flex-row max-md:items-center max-md:p-1.5"
      style={{ "--rail-width": `${MIN_SIDEBAR_WIDTH}px` }}
    >
      <div class="sidebar-panel relative flex h-full w-full flex-col items-center overflow-hidden rounded-panel border border-line bg-surface shadow-e2 max-md:h-12 max-md:flex-row max-md:gap-1 max-md:rounded-control max-md:px-2">
        <div class="mt-4xs flex aspect-square w-[2.375rem] flex-none items-center justify-center max-md:mt-0">
          <img
            src="/favicon_dark.png"
            alt="Vektor"
            class="app-logo-mark-light h-7 w-7 object-contain"
          />
          <img
            src="/favicon_light.png"
            alt="Vektor"
            class="app-logo-mark-dark h-7 w-7 object-contain"
          />
        </div>

        {}
        <Show when={props.tabs.length > 1}>
          <nav class="mt-4xs flex flex-none flex-col items-center gap-5xs max-md:mt-0 max-md:flex-row">
            <For each={props.tabs}>
              {(tab) => (
                <button
                  type="button"
                  onClick={() => props.onSelect(tab.id)}
                  class="focus-ring flex h-9 w-9 items-center justify-center rounded-control transition-colors"
                  classList={{
                    "bg-surface-selected text-ink": props.activeTab === tab.id,
                    "text-ink-subtle hover:bg-surface-hover hover:text-ink":
                      props.activeTab !== tab.id,
                  }}
                  title={tab.label}
                  aria-label={tab.label}
                  aria-current={props.activeTab === tab.id ? "page" : undefined}
                >
                  <Icon name={tab.icon} class="h-5 w-5" />
                </button>
              )}
            </For>
          </nav>
        </Show>

        <div class="flex-1" />

        <div class="relative flex flex-none items-center py-3 max-md:py-0 max-md:pl-1">
          <UserProfile />
        </div>
      </div>
    </div>
  );
}

function SpacesOverviewContainer(props: { creating?: boolean }) {
  const t = useTranslation();

  const {
    spaces,
    isLoading,
    createSpace,
    deleteSpace,
    leaveSpace,
    gainAccess,
    canCreateSpace,
  } = useSpace();
  const toast = useToast();
  const { pinnedSpaceIds, togglePin } = usePinnedSpaces();
  const [showCreateDialog, setShowCreateDialog] = createSignal(props.creating === true);
  const [pendingDelete, setPendingDelete] = createSignal<OverviewSpace | null>(null);

  const overviewSpaces = createMemo(() => {
    const pinned = pinnedSpaceIds();
    return (spaces() ?? []).map((space: ApiSpace) => ({
      id: space.id,
      name: space.name,
      slug: space.slug,
      description: space.preferences?.description,
      members: space.memberCount,
      role: space.userRole,
      adminAccess: space.adminAccess,
      color: space.preferences?.brandColor,
      logoSvg: space.preferences?.logoSvg,
      pinned: pinned.has(space.id),
    }));
  });

  return (
    <main class="min-w-0 flex-1 md:my-2 md:mr-2 md:ml-2 md:min-h-0 md:overflow-y-auto md:rounded-card md:border md:border-line md:bg-surface-elevated md:shadow-e1">
      <CreateSpaceDialog
        show={showCreateDialog()}
        onUpdateShow={setShowCreateDialog}
        onCreate={async (data) => {
          const newSpace = await createSpace(data.name, data.slug, {
            brandColor: data.brandColor,
            logoSvg: data.logoSvg,
          });
          window.location.href = spaceUrl(newSpace.slug, "/");
        }}
      />

      <DeleteSpaceDialog
        space={pendingDelete()}
        onCancel={() => setPendingDelete(null)}
        onConfirm={async (spaceId) => {
          await deleteSpace(spaceId);
          setPendingDelete(null);
        }}
      />

      <SpacesOverview
        spaces={overviewSpaces()}
        loading={isLoading()}
        onTogglePin={togglePin}
        onCreate={() => setShowCreateDialog(true)}
        onDelete={setPendingDelete}
        onLeave={async (space) => {
          if (
            !(await confirmDialog(
              t(
                "Leave {name}? You will lose access until someone invites you again.",
              ).replace("{name}", space.name),
              { tone: "danger", confirmLabel: t("Leave space") },
            ))
          )
            return;
          try {
            await leaveSpace(space.id);
            toast.success(t("You left {name}").replace("{name}", space.name));
          } catch (error) {
            toast.error(
              error instanceof Error ? error.message : t("Failed to leave space"),
            );
          }
        }}
        onGainAccess={async (space) => {
          try {
            await gainAccess(space.id);
            toast.success(
              t("You now have owner access to {name}").replace("{name}", space.name),
            );
          } catch (error) {
            toast.error(
              error instanceof Error ? error.message : t("Failed to gain access"),
            );
          }
        }}
        canCreate={canCreateSpace() === true}
      >
        <ReceivedInvitations />
      </SpacesOverview>
    </main>
  );
}

function SpacesStartContainer(props: { spaceSlug: string | null; creating?: boolean }) {
  const { createSpace, canCreateSpace } = useSpace();
  const [showCreateDialog, setShowCreateDialog] = createSignal(props.creating === true);
  usePopoverSheets();

  return (
    <>
      <CreateSpaceDialog
        show={showCreateDialog()}
        onUpdateShow={setShowCreateDialog}
        onCreate={async (data) => {
          const newSpace = await createSpace(data.name, data.slug, {
            brandColor: data.brandColor,
            logoSvg: data.logoSvg,
          });
          window.location.href = spaceUrl(newSpace.slug, "/");
        }}
      />
      <SpacesStart
        continueHref={props.spaceSlug && spaceUrl(props.spaceSlug, "/")}
        canCreate={canCreateSpace() === true}
        onCreate={() => setShowCreateDialog(true)}
        profile={<UserProfile />}
      >
        <ReceivedInvitations />
      </SpacesStart>
      <ToastContainer />
      <DialogHost />
      <AndroidAssistantLauncher />
    </>
  );
}

function UsersOverviewContainer(props: {
  users: InstanceUser[];
  loading: boolean;
  paging: boolean;
  error: string | null;
  hasPrevPage: boolean;
  hasNextPage: boolean;
  onPrev: () => void;
  onNext: () => void;
}) {
  const lang = useLocale();
  const overviewUsers = createMemo(() =>
    props.users.map((user) => ({
      id: user.id,
      name: user.name,
      email: user.email,
      image: user.image,
      groups: user.groups,
      joined: formatAbsoluteDate(user.createdAt, lang),
    })),
  );

  return (
    <main class="min-w-0 flex-1 md:my-2 md:mr-2 md:ml-2 md:overflow-clip md:rounded-card md:border md:border-line md:bg-surface-elevated md:shadow-e1">
      <UsersOverview
        users={overviewUsers()}
        loading={props.loading}
        paging={props.paging}
        error={props.error}
        hasPrevPage={props.hasPrevPage}
        hasNextPage={props.hasNextPage}
        onPrev={props.onPrev}
        onNext={props.onNext}
      />
    </main>
  );
}

function SpacesShell(props: { initialTab?: SpacesTab; creating?: boolean }) {
  const t = useTranslation();

  const [activeTab, setActiveTab] = createSignal<SpacesTab>(props.initialTab ?? "spaces");
  usePopoverSheets();
  const {
    isInstanceAdmin,
    users,
    isLoading,
    isFetching,
    error,
    hasPrevPage,
    hasNextPage,
    nextPage,
    prevPage,
  } = useInstanceUsers(() => activeTab() === "users");

  const tabs = createMemo<RailTab[]>(() => [
    { id: "spaces", label: t("Spaces"), icon: "grid-grid" },
    ...(isInstanceAdmin() === true
      ? [{ id: "users", label: t("Users"), icon: "users" } as const]
      : []),
  ]);

  function selectTab(tab: SpacesTab) {
    setActiveTab(tab);
    const url = new URL(window.location.href);
    if (tab === "spaces") url.searchParams.delete("tab");
    else url.searchParams.set("tab", tab);
    window.history.replaceState(null, "", url);
  }

  const resolvedTab = createMemo<SpacesTab>(() =>
    activeTab() === "users" && isInstanceAdmin() === false ? "spaces" : activeTab(),
  );

  return (
    <div class="flex min-h-screen max-md:flex-col md:h-dvh">
      <SpacesRail tabs={tabs()} activeTab={resolvedTab()} onSelect={selectTab} />
      <Show
        when={resolvedTab() === "users"}
        fallback={<SpacesOverviewContainer creating={props.creating} />}
      >
        <UsersOverviewContainer
          users={users()}
          loading={isLoading()}
          paging={isFetching() && !isLoading()}
          error={error()}
          hasPrevPage={hasPrevPage()}
          hasNextPage={hasNextPage()}
          onPrev={prevPage}
          onNext={nextPage}
        />
      </Show>
      <ToastContainer />
      <DialogHost />
      <AndroidAssistantLauncher />
    </div>
  );
}

export function SpacesApp(props: Props) {
  if (!isServer) {
    api.setCacheScope(props.cacheScope);
  }

  return (
    <LocaleContext.Provider value={props.lang}>
      <QueryClientContext.Provider value={islandQueryClient()}>
        <Show
          when={props.start}
          fallback={
            <SpacesShell initialTab={props.initialTab} creating={props.creating} />
          }
        >
          {(start) => (
            <SpacesStartContainer
              spaceSlug={start().spaceSlug}
              creating={props.creating}
            />
          )}
        </Show>
      </QueryClientContext.Provider>
    </LocaleContext.Provider>
  );
}
