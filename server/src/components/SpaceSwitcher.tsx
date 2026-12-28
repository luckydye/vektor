import { createMemo, createSignal, onMount } from "solid-js";
import { canAccessSettings, isOwner } from "#acl/permissions.ts";
import { confirmDialog } from "#composeables/useDialogs.ts";
import { usePinnedSpaces } from "#composeables/usePinnedSpaces.ts";
import { type Space as ApiSpace, useSpace } from "#composeables/useSpace.ts";
import { useToast } from "#composeables/useToast.ts";
import { useTranslation } from "#composeables/useTranslation.ts";
import { hasSpacesOverview } from "#config";
import {
  type MobileHosts,
  mobileHosts,
  openMobileHostPicker,
  switchMobileHost,
} from "#utils/nativeApp.ts";
import { spaceSelectorSlots } from "#utils/pinnedSpaces.ts";
import { siteUrl, spacePath, spacesDomain, spaceUrl } from "#utils/spaceAddress.ts";
import { CreateSpaceDialog } from "./CreateSpaceDialog.tsx";
import { SpaceSelector } from "./SpaceSelector.tsx";

interface Props {
  variant?: "sidebar" | "dock" | "sheet";
}

export function SpaceSwitcher(props: Props) {
  const t = useTranslation();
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
    spaceSelectorSlots(
      uiSpaces(),
      pinnedSpaceIds(),
      // Without the overview this list is the only way to the others.
      hasSpacesOverview() ? undefined : Number.POSITIVE_INFINITY,
    ),
  );

  const currentUiSpace = createMemo(
    () => uiSpaces().find((space) => space.id === currentSpace()?.id) ?? null,
  );

  const userCanLeaveSpace = createMemo(() => {
    const space = currentSpace();
    return !spaceIsLoading() && !!space && !isOwner(space.userRole) && !space.adminAccess;
  });

  // The desktop sidebar has its own settings link.
  const settingsHref = () =>
    props.variant === "sheet" && canAccessSettings(currentSpace()?.userRole)
      ? spacePath(currentSpace()?.slug, "/settings")
      : undefined;

  // The Android app's servers. Only the client can see the app, so they arrive after mount.
  const [hosts, setHosts] = createSignal<MobileHosts>();
  onMount(() => setHosts(mobileHosts()));
  const selectorHosts = () => {
    const known = hosts();
    return known?.hosts.map((url) => ({
      url,
      label: new URL(url).host,
      current: url === known.current,
    }));
  };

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
      window.location.href = siteUrl("/spaces");
    } catch (error) {
      useToast().error(
        error instanceof Error ? error.message : t("Failed to leave space"),
      );
    }
  }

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
      <SpaceSelector
        variant={props.variant ?? "sidebar"}
        spaces={selectorSpaces()}
        current={currentUiSpace()}
        allSpacesHref={hasSpacesOverview() ? siteUrl("/spaces") : undefined}
        settingsHref={settingsHref()}
        canCreateSpaces={canCreateSpace() === true}
        canLeave={userCanLeaveSpace()}
        loading={spaceIsLoading()}
        onSelect={(space) => {
          const full = spaces()?.find((s: ApiSpace) => s.id === space.id);
          if (full) window.location.href = spaceUrl(full.slug, "/");
        }}
        onCreate={() => {
          // The host of a space answers for no other space, so only the site can create one.
          if (spacesDomain()) window.location.href = siteUrl("/spaces?create");
          else setShowCreateDialog(true);
        }}
        onLeave={() => void handleLeaveSpace()}
        hosts={selectorHosts()}
        onSelectHost={switchMobileHost}
        onAddHost={openMobileHostPicker}
      />
    </>
  );
}
