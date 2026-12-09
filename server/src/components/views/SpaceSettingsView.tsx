import { createMemo, Show } from "solid-js";
import { canAccessSettings } from "#acl/permissions.ts";
import { NoAccess } from "#components/NoAccess.tsx";
import { SpaceSettings } from "#components/SpaceSettings.tsx";
import { usePageTitle } from "#composeables/usePageTitle.ts";
import { useSpace } from "#composeables/useSpace.ts";

export function SpaceSettingsView() {
  const { currentSpace } = useSpace();
  const isOwner = createMemo(() => canAccessSettings(currentSpace()?.userRole));

  usePageTitle("Settings");

  return (
    <Show when={currentSpace()}>
      <inset-view class="content-pane block h-full px-5 pb-20 *:mx-auto *:w-full *:max-w-(--document-width) print:px-0">
        <Show when={isOwner()} fallback={<NoAccess />}>
          <SpaceSettings />
        </Show>
      </inset-view>
    </Show>
  );
}
