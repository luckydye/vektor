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
        <inset-view class="page-spacing block h-full pb-20 content-pane max-md:pb-[var(--mobile-dock-space)] lg:pb-8">
          <Search spaceId={space().id} />
        </inset-view>
      )}
    </Show>
  );
}
