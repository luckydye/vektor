import { createMemo, createSignal, Show } from "solid-js";
import { useSpaceLayout } from "#composeables/useSpaceLayout.ts";
import { useToast } from "#composeables/useToast.ts";
import {
  moveItem,
  type SidebarLayout,
  type SidebarSection,
  toggleItem,
} from "#utils/spaceLayout.ts";
import { FilterSelect, type FilterSelectOption } from "./FilterSelect.tsx";
import { SidebarLayoutEditor } from "./SidebarLayoutEditor.tsx";

const SECTION_LABELS: Record<SidebarSection, string> = {
  apps: "Apps",
  bots: "Bots",
  pinned: "Pinned documents",
  categories: "Categories",
};

export function SpaceLayoutSettings() {
  const layout = useSpaceLayout();
  const toast = useToast();
  const [saving, setSaving] = createSignal(false);

  async function save(change: () => Promise<void>) {
    setSaving(true);
    try {
      await change();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to save the layout");
    } finally {
      setSaving(false);
    }
  }

  const saveSidebar = (change: Partial<SidebarLayout>) =>
    void save(() => layout.setSidebar({ ...layout.sidebar(), ...change }));

  const homeOptions = createMemo<FilterSelectOption[]>(() => {
    const options: FilterSelectOption[] = [
      { value: "", label: "Activity" },
      ...layout.homeCandidates().map((app) => ({ value: app.id, label: app.title })),
    ];
    const home = layout.homeApp();
    if (layout.homeAvailable() === false && home) {
      options.push({ value: home.id, label: `${home.id} (not installed)` });
    }
    return options;
  });

  return (
    <div class="flex flex-col gap-6">
      <div>
        <label for="settings-home-app" class="form-label">
          Home
        </label>
        <FilterSelect
          id="settings-home-app"
          value={layout.homeApp()?.id ?? ""}
          disabled={saving()}
          options={homeOptions()}
          onChange={(id) => void save(() => layout.setHomeApp(id || null))}
        />
        <p class="form-hint">
          What the space opens with. Apps with a "home" view can be chosen.
        </p>
      </div>

      <SidebarLayoutEditor
        title="Sidebar"
        disabled={saving()}
        items={layout.sidebar().sections.map((id) => ({
          id,
          label: SECTION_LABELS[id],
          visible: !layout.sidebar().hiddenSections.includes(id),
        }))}
        onMove={(id, step) =>
          saveSidebar({
            sections: moveItem(layout.sidebar().sections, id as SidebarSection, step),
          })
        }
        onToggle={(id, visible) =>
          saveSidebar({
            hiddenSections: toggleItem(
              layout.sidebar().hiddenSections,
              id as SidebarSection,
              !visible,
            ),
          })
        }
      />

      <Show when={layout.sidebarApps().length > 0}>
        <SidebarLayoutEditor
          title="Apps in the sidebar"
          disabled={saving()}
          items={layout.sidebarApps().map(({ id, title }) => ({
            id,
            label: title,
            visible: !layout.sidebar().hiddenApps.includes(id),
          }))}
          onMove={(id, step) =>
            saveSidebar({
              apps: moveItem(
                layout.sidebarApps().map((app) => app.id),
                id,
                step,
              ),
            })
          }
          onToggle={(id, visible) =>
            saveSidebar({
              hiddenApps: toggleItem(layout.sidebar().hiddenApps, id, !visible),
            })
          }
        />
      </Show>
    </div>
  );
}
