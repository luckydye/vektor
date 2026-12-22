import { createMemo } from "solid-js";
import { api } from "#api/client.ts";
import { hasExtensionRoutePlacement } from "#extensions/manager.ts";
import {
  appRouteId,
  orderApps,
  parseAppRouteId,
  parseSidebarLayout,
  type SidebarLayout,
} from "#utils/spaceLayout.ts";
import { spacePreferenceKeys } from "#utils/spacePreferences.ts";
import { useExtensions } from "./useExtensions.ts";
import { useSpace } from "./useSpace.ts";

/** What a space shows as its home and in its sidebar. */
export function useSpaceLayout() {
  const { currentSpace } = useSpace();
  const { extensions, isLoaded, error } = useExtensions();
  const preference = (key: string) => currentSpace()?.preferences?.[key];

  const routes = createMemo(() =>
    extensions()
      .filter((extension) => extension.enabled)
      .flatMap((extension) =>
        (extension.routes ?? []).map((route) => ({
          id: appRouteId(extension.id, route.path),
          extensionId: extension.id,
          route,
          title: route.menuItem?.title ?? route.title ?? extension.name,
        })),
      ),
  );

  const homeApp = createMemo(() => {
    const id = preference(spacePreferenceKeys.homeApp);
    return id ? { id, ...parseAppRouteId(id) } : null;
  });
  const homeCandidates = createMemo(() =>
    routes().filter(({ route }) => hasExtensionRoutePlacement(route, "home")),
  );
  const sidebar = createMemo(() =>
    parseSidebarLayout(preference(spacePreferenceKeys.sidebar)),
  );
  const sidebarApps = createMemo(() =>
    orderApps(
      sidebar(),
      routes().filter(
        ({ route }) => route.menuItem && hasExtensionRoutePlacement(route, "standalone"),
      ),
    ),
  );

  async function save(key: string, value: string) {
    const space = currentSpace();
    if (!space) throw new Error("No space selected");
    await api.space.patch(space.id, { preferences: { [key]: value } });
  }

  return {
    homeApp,
    homeCandidates,
    /** Whether the chosen home can be shown; undefined until the extensions are known. */
    homeAvailable: createMemo(() => {
      const home = homeApp();
      if (!home || homeCandidates().some(({ id }) => id === home.id)) return true;
      return isLoaded() || error() ? false : undefined;
    }),
    sidebar,
    sidebarApps,
    setHomeApp: (id: string | null) => save(spacePreferenceKeys.homeApp, id ?? ""),
    setSidebar: (layout: SidebarLayout) =>
      save(spacePreferenceKeys.sidebar, JSON.stringify(layout)),
  };
}
