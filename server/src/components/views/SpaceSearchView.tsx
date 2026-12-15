import { Show } from "solid-js";
import { Search } from "#components/Search.tsx";
import { usePageTitle } from "#composeables/usePageTitle.ts";
import { useSpace } from "#composeables/useSpace.ts";

export function SpaceSearchView() {
  const { currentSpace } = useSpace();

  usePageTitle("Search");

  return (
    <Show when={currentSpace()}>
      {(space) => (
        <inset-view class="content-pane block h-full page-spacing pb-20 max-md:pb-[var(--mobile-dock-space)] lg:pb-8">
          <Search spaceId={space().id} />
        </inset-view>
      )}
    </Show>
  );
}
