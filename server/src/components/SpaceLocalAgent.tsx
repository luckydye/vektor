import { createMemo, createSignal, For, Show } from "solid-js";
import { api } from "#api/client.ts";
import { useQuery } from "#composeables/query.ts";
import { useSpace } from "#composeables/useSpace.ts";
import { useToast } from "#composeables/useToast.ts";
import { spacePreferenceKeys } from "#utils/spacePreferences.ts";
import { SettingsSection } from "./SettingsSection.tsx";

const KNOWN_AGENTS = [
  { id: "antigravity", name: "Antigravity", binary: "agy" },
  { id: "claude", name: "Claude Code", binary: "claude" },
  { id: "codex", name: "Codex", binary: "codex" },
  { id: "opencode", name: "OpenCode", binary: "opencode" },
] as const;

export function SpaceLocalAgent() {
  const { currentSpace } = useSpace();
  const toast = useToast();
  const [saving, setSaving] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);

  const { data } = useQuery({
    queryKey: () => ["local-agents"] as const,
    queryFn: () => api.localAgents.list(),
  });

  const detectedById = createMemo(() => {
    const map = new Map<string, { id: string; name: string; command: string }>();
    for (const agent of data()?.agents ?? []) {
      map.set(agent.id, agent);
    }
    return map;
  });

  const selected = createMemo(
    () => currentSpace()?.preferences?.[spacePreferenceKeys.localAgent] ?? "",
  );

  async function select(value: string) {
    const space = currentSpace();
    if (!space || saving() || value === selected()) return;
    setSaving(true);
    setError(null);
    try {
      await api.space.patch(space.id, {
        preferences: { [spacePreferenceKeys.localAgent]: value },
      });
      toast.success("Local AI agent updated");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to update local AI agent");
    } finally {
      setSaving(false);
    }
  }

  return (
    <SettingsSection
      id="local-agent"
      title="Local AI agent"
      description="Use a local CLI agent installed on this Mac to power chat and bots in this space, with access to Vektor's tools."
      icon="source-code"
    >
      <div class="space-y-2">
        <button
          type="button"
          disabled={saving()}
          onClick={() => void select("")}
          class="flex w-full items-center justify-between rounded-control border px-3 py-2.5 text-left transition-colors"
          classList={{
            "border-primary-500 bg-primary-500/5": selected() === "",
            "border-line bg-surface-sunken hover:border-line-strong": selected() !== "",
          }}
        >
          <div>
            <p class="font-medium text-ink text-ui">Automatic</p>
            <p class="text-ink-subtle text-ui-sm">
              Use the first detected local agent when no other AI model is connected.
            </p>
          </div>
          <Show when={selected() === ""}>
            <span class="font-medium text-primary-500 text-ui-sm">Active</span>
          </Show>
        </button>

        <For each={KNOWN_AGENTS}>
          {(agent) => {
            const installed = () => detectedById().get(agent.id);
            const active = () => selected() === agent.id;
            return (
              <button
                type="button"
                disabled={saving() || !installed()}
                onClick={() => void select(agent.id)}
                class="flex w-full items-center justify-between rounded-control border px-3 py-2.5 text-left transition-colors disabled:cursor-not-allowed disabled:opacity-50"
                classList={{
                  "border-primary-500 bg-primary-500/5": active(),
                  "border-line bg-surface-sunken hover:border-line-strong": !active(),
                }}
              >
                <div class="min-w-0">
                  <p class="font-medium text-ink text-ui">{agent.name}</p>
                  <p class="truncate font-mono text-ink-subtle text-ui-sm">
                    {installed()?.command ?? `${agent.binary} not found`}
                  </p>
                </div>
                <Show when={active()}>
                  <span class="shrink-0 font-medium text-primary-500 text-ui-sm">
                    Active
                  </span>
                </Show>
              </button>
            );
          }}
        </For>

        <button
          type="button"
          disabled={saving()}
          onClick={() => void select("none")}
          class="flex w-full items-center justify-between rounded-control border px-3 py-2.5 text-left transition-colors"
          classList={{
            "border-primary-500 bg-primary-500/5": selected() === "none",
            "border-line bg-surface-sunken hover:border-line-strong":
              selected() !== "none",
          }}
        >
          <div>
            <p class="font-medium text-ink text-ui">Disabled</p>
            <p class="text-ink-subtle text-ui-sm">
              Do not use a local CLI agent in this space.
            </p>
          </div>
          <Show when={selected() === "none"}>
            <span class="font-medium text-primary-500 text-ui-sm">Active</span>
          </Show>
        </button>
      </div>

      <Show when={error()}>
        <p class="mt-2 text-danger-text text-ui-sm">{error()}</p>
      </Show>
    </SettingsSection>
  );
}
