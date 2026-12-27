/** The parts of the sidebar a space can reorder or hide. */
export const SIDEBAR_SECTIONS = ["apps", "bots", "pinned", "categories"] as const;

export type SidebarSection = (typeof SIDEBAR_SECTIONS)[number];

/** Stored as JSON in the space's `sidebar` preference. Apps are named by `appRouteId`. */
export interface SidebarLayout {
  sections: SidebarSection[];
  hiddenSections: SidebarSection[];
  apps: string[];
  hiddenApps: string[];
}

function isSection(value: unknown): value is SidebarSection {
  return (SIDEBAR_SECTIONS as readonly unknown[]).includes(value);
}

function strings(value: unknown, name: string): string[] {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
    throw new Error(`sidebar.${name} must be a list of strings`);
  }
  return [...new Set(value as string[])];
}

function sections(value: unknown, name: string): SidebarSection[] {
  const names = strings(value, name);
  if (!names.every(isSection)) {
    throw new Error(`sidebar.${name} may only name ${SIDEBAR_SECTIONS.join(", ")}`);
  }
  return names;
}

/** Throws on a malformed layout. Sections the layout does not name come last. */
export function parseSidebarLayout(preference: string | undefined): SidebarLayout {
  if (!preference) {
    return {
      sections: [...SIDEBAR_SECTIONS],
      hiddenSections: [],
      apps: [],
      hiddenApps: [],
    };
  }
  const layout = JSON.parse(preference) as Record<keyof SidebarLayout, unknown>;
  return {
    sections: [
      ...new Set([...sections(layout.sections, "sections"), ...SIDEBAR_SECTIONS]),
    ],
    hiddenSections: sections(layout.hiddenSections, "hiddenSections"),
    apps: strings(layout.apps, "apps"),
    hiddenApps: strings(layout.hiddenApps, "hiddenApps"),
  };
}

export function appRouteId(extensionId: string, route: string): string {
  return `${extensionId}:${route}`;
}

export function parseAppRouteId(id: string): { extensionId: string; route: string } {
  const separator = id.indexOf(":");
  if (separator < 1 || separator === id.length - 1) {
    throw new Error(`"${id}" does not name an app route, e.g. crm:dashboard`);
  }
  return { extensionId: id.slice(0, separator), route: id.slice(separator + 1) };
}

/** Apps in the layout's order; ones it does not know yet follow in their own order. */
export function orderApps<T extends { id: string }>(
  layout: SidebarLayout,
  apps: T[],
): T[] {
  const position = (app: T) => {
    const index = layout.apps.indexOf(app.id);
    return index === -1 ? layout.apps.length : index;
  };
  return [...apps].sort((a, b) => position(a) - position(b));
}

export function moveItem<T>(items: readonly T[], item: T, step: -1 | 1): T[] {
  const from = items.indexOf(item);
  const to = from + step;
  if (from === -1 || to < 0 || to >= items.length) return [...items];
  const moved = [...items];
  moved.splice(from, 1);
  moved.splice(to, 0, item);
  return moved;
}

export function toggleItem<T>(items: readonly T[], item: T, included: boolean): T[] {
  const others = items.filter((entry) => entry !== item);
  return included ? [...others, item] : others;
}
