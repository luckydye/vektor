import { Show } from "solid-js";
import { canAccessSettings } from "#acl/permissions.ts";
import { ExtensionView } from "#components/ExtensionView.tsx";
import { SpaceActivity } from "#components/SpaceActivity.tsx";
import { usePageTitle } from "#composeables/usePageTitle.ts";
import { useSpace } from "#composeables/useSpace.ts";
import { useSpaceLayout } from "#composeables/useSpaceLayout.ts";
import { useTranslation } from "#composeables/useTranslation.ts";
import { spacePath } from "#utils/utils.ts";

export function SpaceHomeView() {
  const t = useTranslation();
  const { currentSpace } = useSpace();
  const { homeApp, homeAvailable } = useSpaceLayout();

  usePageTitle(null);

  return (
    <Show when={homeApp()} fallback={<SpaceActivity />}>
      {(home) => (
        <div class="relative flex h-dvh flex-col overflow-x-hidden max-md:h-(--app-height)">
          <inset-view class="content-pane relative block h-full flex-1 overflow-hidden">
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
