import { createSignal, For, Show } from "solid-js";
import { useSpaceLayout } from "#composeables/useSpaceLayout.ts";
import { useToast } from "#composeables/useToast.ts";
import {
  moveItem,
  type SidebarLayout,
  type SidebarSection,
  toggleItem,
} from "#utils/spaceLayout.ts";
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

  return (
    <div class="flex flex-col gap-6">
      <div>
        <label for="settings-home-app" class="form-label">
          Home
        </label>
        <select
          id="settings-home-app"
          class="form-control"
          disabled={saving()}
          onChange={(event) => {
            const id = event.currentTarget.value;
            void save(() => layout.setHomeApp(id || null));
          }}
        >
          <option value="" selected={!layout.homeApp()}>
            Activity
          </option>
          <For each={layout.homeCandidates()}>
            {(app) => (
              <option value={app.id} selected={layout.homeApp()?.id === app.id}>
                {app.title}
              </option>
            )}
          </For>
          <Show when={layout.homeAvailable() === false && layout.homeApp()}>
            {(home) => (
              <option value={home().id} selected>
                {home().id} (not installed)
              </option>
            )}
          </Show>
        </select>
        <p class="form-hint">
          What everyone sees when they open the space. Apps with a "home" view can be
          chosen.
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
