import { useNavigate } from "@solidjs/router";
import { createMemo, createSignal, For, Show } from "solid-js";
import { canAccessSettings, channelOfBotPrincipal } from "#acl/permissions.ts";
import type { ExtensionDraftBundle } from "#api/client.ts";
import { confirmDialog } from "#composeables/useDialogs.ts";
import { useDockedWindows } from "#composeables/useDockedWindows.ts";
import { DRAFT_PANEL_DEFAULTS, draftPanelId } from "#composeables/useDraftPanels.ts";
import { useExtensionDraft } from "#composeables/useExtensionDrafts.ts";
import { useExtensions } from "#composeables/useExtensions.ts";
import { useIsDesktop } from "#composeables/useIsDesktop.ts";
import { useRoute } from "#composeables/useRoute.ts";
import { useSpace } from "#composeables/useSpace.ts";
import { useSpaceLayout } from "#composeables/useSpaceLayout.ts";
import { useToast } from "#composeables/useToast.ts";
import { APP_PERMISSIONS } from "#extensions/app/permissions.ts";
import { hasExtensionRoutePlacement } from "#extensions/manager.ts";
import { appRouteId } from "#utils/spaceLayout.ts";
import { AppPreviewFrame } from "./AppPreviewFrame.tsx";
import { Button } from "./Button.tsx";
import { DockedPanel } from "./DockedPanel.tsx";
import { ViewSkeleton } from "./ViewSkeleton.tsx";

const COMPACT_WIDTH = 480;

interface Props {
  extensionId: string;
  name: string;
  createdBy: string | null;
  documentId: string | null;
}

/** The app as its draft has it, next to the chat that changes it. Every saved draft shows up here. */
export function ExtensionDraftPanel(props: Props) {
  const navigate = useNavigate();
  const toast = useToast();
  const { currentSpace } = useSpace();
  const { extensions } = useExtensions();
  const layout = useSpaceLayout();
  const { windows } = useDockedWindows();
  const panelId = () => draftPanelId(props.extensionId);
  const draft = useExtensionDraft(
    () => props.extensionId,
    () => windows().get(panelId())?.open ?? false,
  );
  const { pathname } = useRoute();
  const isDesktop = useIsDesktop();
  const [chosenRoute, setChosenRoute] = createSignal<string | null>(null);

  const installed = createMemo(
    () => extensions().find((extension) => extension.id === props.extensionId) ?? null,
  );
  const route = createMemo(() => {
    const routes = draft.bundle()?.routes ?? [];
    return routes.find(({ path }) => path === chosenRoute()) ?? routes[0] ?? null;
  });
  const publishLabel = () => (installed() ? "Update app" : "Add to space");
  /** The chat of the bot that made the draft, unless it is already open next to it. */
  const chatPath = createMemo(() => {
    const channelId = props.createdBy && channelOfBotPrincipal(props.createdBy);
    const path = channelId && `/bots/${channelId}`;
    return path && !pathname().endsWith(path) ? path : null;
  });
  /** Leaves the narrow titlebar to the title and the two decisions. */
  const compact = createMemo(
    () => !isDesktop() || (windows().get(panelId())?.width ?? 0) < COMPACT_WIDTH,
  );

  async function setAsHome(id: string) {
    try {
      await layout.setHomeApp(id);
      navigate("/");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to change the home");
    }
  }

  async function apply(bundle: ExtensionDraftBundle) {
    const replaced = installed()?.version;
    const confirmed = await confirmDialog(
      [
        replaced
          ? `Everyone in the space gets version ${bundle.version} instead of ${replaced}. You can go back in the settings.`
          : "Everyone in the space can use it from then on.",
        bundle.permissions.length > 0
          ? `The app can:\n${bundle.permissions.map((permission) => `• ${APP_PERMISSIONS[permission]}`).join("\n")}`
          : "The app has no access to the space's documents.",
      ].join("\n\n"),
      {
        title: replaced ? `Update ${bundle.name}?` : `Add ${bundle.name} to the space?`,
        confirmLabel: publishLabel(),
      },
    );
    if (!confirmed) return;
    try {
      await draft.apply(bundle);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to add the app");
      return;
    }
    const placed = (placement: "home" | "standalone") =>
      bundle.routes.find((candidate) => hasExtensionRoutePlacement(candidate, placement));
    const home = placed("home");
    const homeId = home && appRouteId(bundle.id, home.path);
    const page = placed("standalone");
    const offersHome =
      homeId &&
      layout.homeApp()?.id !== homeId &&
      canAccessSettings(currentSpace()?.userRole);
    toast.show(`${bundle.name} is ready to use`, "success", 8000, {
      action: offersHome
        ? { label: "Use as home", run: () => setAsHome(homeId) }
        : page && { label: "Open", run: () => navigate(`/x/${page.path}`) },
    });
  }

  async function discard() {
    const confirmed = await confirmDialog(`Discard the draft of ${props.name}?`, {
      tone: "danger",
      confirmLabel: "Discard",
    });
    if (!confirmed) return;
    try {
      await draft.discard(props.extensionId);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to discard the draft");
    }
  }

  return (
    <DockedPanel
      id={panelId()}
      title={props.name}
      defaultSide={DRAFT_PANEL_DEFAULTS.side}
      defaultWidth={DRAFT_PANEL_DEFAULTS.width}
      actions={
        <>
          <Show when={draft.bundle()}>
            {(bundle) => (
              <>
                <Show when={bundle().routes.length > 1}>
                  <select
                    class="h-7 max-w-[10rem] rounded-control bg-transparent px-1.5 text-ink-muted text-ui-sm hover:bg-surface-hover"
                    aria-label="View of the app"
                    onChange={(event) => setChosenRoute(event.currentTarget.value)}
                  >
                    <For each={bundle().routes}>
                      {({ path, title }) => (
                        <option value={path} selected={path === route()?.path}>
                          {title ?? path}
                        </option>
                      )}
                    </For>
                  </select>
                </Show>
                <Show when={!compact()}>
                  <span
                    class="flex flex-none items-center gap-1"
                    title={`Version ${bundle().version}. Only editors see it until it is added.`}
                  >
                    <span class="rounded-pill bg-accent-soft px-2 py-0.5 font-medium text-accent-text text-ui-xs">
                      Draft
                    </span>
                    <span class="whitespace-nowrap text-ink-subtle text-ui-xs tabular-nums">
                      v{bundle().version}
                    </span>
                  </span>
                </Show>
              </>
            )}
          </Show>
          <Show when={!compact() && chatPath()}>
            {(path) => (
              <Button
                variant="ghost"
                size="small"
                text="Ask for changes"
                onClick={() => navigate(path())}
              />
            )}
          </Show>
          <Button
            variant="ghost"
            size="small"
            text="Discard"
            disabled={draft.isSaving()}
            onClick={() => void discard()}
          />
          <Show when={draft.bundle()?.canApply && draft.bundle()}>
            {(bundle) => (
              <Button
                size="small"
                text={draft.isSaving() ? "Saving…" : publishLabel()}
                disabled={draft.isSaving()}
                onClick={() => void apply(bundle())}
              />
            )}
          </Show>
        </>
      }
    >
      <Show when={draft.isPending()}>
        <ViewSkeleton />
      </Show>
      <Show when={draft.error() && !draft.isPending()}>
        <p class="form-error m-4">{draft.error()?.message}</p>
      </Show>
      <Show when={!draft.error() && draft.bundle()}>
        {(bundle) => (
          <div class="flex h-full flex-col">
            <Show when={currentSpace()?.id}>
              {(spaceId) => (
                <Show when={route()}>
                  {(shown) => (
                    <AppPreviewFrame
                      spaceId={spaceId()}
                      bundle={bundle()}
                      title={props.name}
                      routePath={shown().path}
                      documentId={props.documentId}
                    />
                  )}
                </Show>
              )}
            </Show>
          </div>
        )}
      </Show>
    </DockedPanel>
  );
}
