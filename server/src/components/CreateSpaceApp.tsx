import { createMemo, createSignal, For, onMount } from "solid-js";
import { isServer } from "solid-js/web";
import { api } from "#api/client.ts";
import { islandQueryClient } from "#composeables/islandQueryClient.ts";
import { QueryClientContext } from "#composeables/query.ts";
import { usePinnedSpaces } from "#composeables/usePinnedSpaces.ts";
import { useSpace } from "#composeables/useSpace.ts";
import { LocaleContext } from "#composeables/useTranslation.ts";
import { hasSpacesOverview } from "#config";
import { spaceSelectorSlots } from "#utils/pinnedSpaces.ts";
import { siteUrl, spacesDomain, spaceUrl } from "#utils/spaceAddress.ts";
import { ENTER_SPACE_TRANSITION } from "#utils/viewTransition.ts";
import { CreateSpace, type NewSpace } from "./CreateSpace.tsx";
import { DialogHost } from "./DialogHost.tsx";
import { SpaceLogo } from "./SpaceLogo.tsx";
import { SpacesRail } from "./SpacesRail.tsx";
import { ToastContainer } from "./ToastContainer.tsx";

interface Props {
  cacheScope: string;
  lang: string;
  initialColor: string;
  /** There is a page to go back to. */
  closable: boolean;
}

interface RailSpace {
  id: string;
  name: string;
  href: string;
  color?: string;
  logoSvg?: string;
}

function SpaceLinks(props: { spaces: RailSpace[] }) {
  return (
    <nav class="mt-3 flex min-h-0 w-full flex-col items-center gap-2 overflow-y-auto py-1">
      <For each={props.spaces}>
        {(space) => (
          <a
            href={space.href}
            data-tooltip={space.name}
            data-tooltip-pos="right"
            aria-label={space.name}
            class="focus-ring flex h-9 w-9 flex-none items-center justify-center overflow-hidden rounded-control transition-opacity hover:opacity-80"
            classList={{ "bg-primary-500": !space.logoSvg }}
            style={space.logoSvg ? undefined : { "background-color": space.color }}
          >
            <SpaceLogo logoSvg={space.logoSvg} class="h-full w-full object-cover" />
          </a>
        )}
      </For>
    </nav>
  );
}

function SpaceLinksContainer(props: { held: boolean }) {
  const { spaces } = useSpace();
  const { pinnedSpaceIds } = usePinnedSpaces();
  const links = createMemo<RailSpace[]>((shown) => {
    if (props.held) return shown;
    return spaceSelectorSlots(
      spaces() ?? [],
      pinnedSpaceIds(),
      // Without the overview this list is the only way to the others.
      hasSpacesOverview() ? undefined : Number.POSITIVE_INFINITY,
    ).map((space) => ({
      id: space.id,
      name: space.name,
      href: spaceUrl(space.slug, "/"),
      color: space.preferences?.brandColor,
      logoSvg: space.preferences?.logoSvg,
    }));
  }, []);
  return <SpaceLinks spaces={links()} />;
}

export function CreateSpaceApp(props: Props) {
  if (!isServer) api.setCacheScope(props.cacheScope);

  // The new space does not join the list while it is being entered.
  const [entering, setEntering] = createSignal(false);

  onMount(() => void import("#editor/elements/tooltip-layer.ts"));

  async function create({ name, slug, brandColor, logoSvg }: NewSpace) {
    // Not in the page from the start, since leaving in any other way is not animated.
    // Not after the request either, as the browser has to see it before it navigates.
    const transition = document.createElement("style");
    transition.textContent = ENTER_SPACE_TRANSITION;
    document.head.append(transition);

    setEntering(true);
    try {
      const space = await api.spaces.post({
        name,
        slug,
        preferences: { brandColor, logoSvg },
      });
      const url = spaceUrl(space.slug, "/");
      // Browsers that can start the page behind this one, so that it opens without a pause.
      const ahead = document.createElement("script");
      ahead.type = "speculationrules";
      ahead.textContent = JSON.stringify({
        prerender: [{ urls: [url], eagerness: "immediate" }],
      });
      document.head.append(ahead);
      // Replaced, so that going back does not lead to the form again.
      return () => window.location.replace(url);
    } catch (error) {
      setEntering(false);
      transition.remove();
      throw error;
    }
  }

  function close() {
    if (window.history.length > 1) window.history.back();
    else window.location.replace(siteUrl("/"));
  }

  return (
    <LocaleContext.Provider value={props.lang}>
      <QueryClientContext.Provider value={islandQueryClient()}>
        <CreateSpace
          domain={spacesDomain()}
          initialColor={props.initialColor}
          rail={
            <SpacesRail>
              <SpaceLinksContainer held={entering()} />
            </SpacesRail>
          }
          checkSlug={api.spaces.slugProblem}
          onCreate={create}
          onClose={props.closable ? close : undefined}
        />
        <ToastContainer />
        <DialogHost />
      </QueryClientContext.Provider>
    </LocaleContext.Provider>
  );
}
