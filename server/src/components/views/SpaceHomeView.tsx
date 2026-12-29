import { Show } from "solid-js";
import { canAccessSettings, canEdit } from "#acl/permissions.ts";
import { ExtensionView } from "#components/ExtensionView.tsx";
import { SpaceActivity } from "#components/SpaceActivity.tsx";
import { SpaceStart } from "#components/SpaceStart.tsx";
import { ViewSkeleton } from "#components/ViewSkeleton.tsx";
import { usePageTitle } from "#composeables/usePageTitle.ts";
import { useSpace } from "#composeables/useSpace.ts";
import { useSpaceLayout } from "#composeables/useSpaceLayout.ts";
import { useSpaceStart } from "#composeables/useSpaceStart.ts";
import { useToast } from "#composeables/useToast.ts";
import { useTranslation } from "#composeables/useTranslation.ts";
import { isNoAuthMode } from "#config";
import { spacePath } from "#utils/spaceAddress.ts";

export function SpaceHomeView() {
  const t = useTranslation();
  const { currentSpace } = useSpace();
  const { homeApp, homeAvailable } = useSpaceLayout();

  const spaceStart = useSpaceStart();
  const settingsHref = (section: string) =>
    canAccessSettings(currentSpace()?.userRole)
      ? spacePath(currentSpace()?.slug, `/settings#${section}`)
      : null;

  usePageTitle(null);

  async function start(request: string) {
    try {
      await spaceStart.start(request, t("Assistant"));
    } catch (error) {
      useToast().error(
        error instanceof Error ? error.message : t("Failed to start the bot"),
      );
    }
  }

  return (
    <Show
      when={homeApp()}
      fallback={
        <Show when={spaceStart.isShown()} fallback={<SpaceActivity />}>
          <div class="relative flex h-dvh flex-col overflow-hidden max-md:-mt-(--safe-area-top)">
            <inset-view class="flex min-h-0 flex-1 flex-col overflow-y-auto p-4 pt-[calc(1rem+var(--safe-area-top))] pb-[var(--mobile-dock-space)] content-pane md:p-5">
              <SpaceStart
                canEdit={canEdit(currentSpace()?.userRole)}
                hasModel={spaceStart.hasModel()}
                isStarting={spaceStart.isStarting()}
                extensionsHref={settingsHref("extensions")}
                inviteHref={isNoAuthMode() ? null : settingsHref("access")}
                newDocumentHref={(type) =>
                  spacePath(currentSpace()?.slug, `/new?type=${type}`)
                }
                onStart={(request) => void start(request)}
              />
            </inset-view>
          </div>
        </Show>
      }
    >
      {(home) => (
        <div class="relative flex h-dvh flex-col overflow-x-hidden max-md:h-(--app-height)">
          <inset-view class="relative block h-full flex-1 overflow-hidden content-pane">
            <Show when={homeAvailable() === undefined}>
              <ViewSkeleton />
            </Show>
            <Show when={homeAvailable() === false}>
              <div class="flex min-h-[60vh] flex-col items-center justify-center gap-3 p-6 text-center text-ink-muted text-ui">
                <p class="font-semibold text-ink text-title-sm">
                  {t("This space's home app is not available")}
                </p>
                <p>{t("It was removed or disabled, or you have no access to it.")}</p>
                <Show when={canAccessSettings(currentSpace()?.userRole)}>
                  <a
                    class="button-link"
                    href={spacePath(currentSpace()?.slug, "/settings#layout")}
                  >
                    {t("Choose another home")}
                  </a>
                </Show>
              </div>
            </Show>
            <Show when={homeAvailable() && currentSpace()?.id}>
              {(spaceId) => (
                <ExtensionView
                  extensionId={home().extensionId}
                  routePath={home().route}
                  spaceId={spaceId()}
                  documentId={null}
                  fill
                />
              )}
            </Show>
          </inset-view>
        </div>
      )}
    </Show>
  );
}
