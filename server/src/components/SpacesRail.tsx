import type { JSX } from "solid-js";
import { MIN_SIDEBAR_WIDTH } from "#utils/sidebarState.ts";
import { UserProfile } from "./UserProfile.tsx";

/** The icon-wide sidebar of the pages that belong to no space. */
export function SpacesRail(props: { children?: JSX.Element }) {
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

        {props.children}

        <div class="flex-1" />

        <div class="relative flex flex-none items-center py-3 max-md:py-0 max-md:pl-1">
          <UserProfile />
        </div>
      </div>
    </div>
  );
}
