import { createEffect, createMemo, createSignal } from "solid-js";
import { api } from "#api/client.ts";
import { useSpace } from "#composeables/useSpace.ts";
import { useToast } from "#composeables/useToast.ts";
import {
  MAX_AI_SYSTEM_PROMPT_LENGTH,
  spacePreferenceKeys,
} from "#utils/spacePreferences.ts";
import { Button } from "./Button.tsx";
import { SettingsSection } from "./SettingsSection.tsx";

export function SpaceAISystemPrompt() {
  const { currentSpace } = useSpace();
  const toast = useToast();

  const [prompt, setPrompt] = createSignal("");
  const [saving, setSaving] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);

  const storedPrompt = createMemo(
    () => currentSpace()?.preferences?.[spacePreferenceKeys.aiSystemPrompt] ?? "",
  );

  let loadedSpaceId: string | null = null;
  createEffect(() => {
    const space = currentSpace();
    if (!space || loadedSpaceId === space.id) return;
    loadedSpaceId = space.id;
    setPrompt(storedPrompt());
    setError(null);
  });

  async function save(event: Event) {
    event.preventDefault();
    const space = currentSpace();
    if (!space) return;
    setSaving(true);
    setError(null);
    try {
      await api.space.patch(space.id, {
        preferences: { [spacePreferenceKeys.aiSystemPrompt]: prompt().trim() },
      });
      toast.success("System prompt saved");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save the system prompt");
    } finally {
      setSaving(false);
    }
  }

  return (
    <SettingsSection
      id="ai-system-prompt"
      title="System prompt"
      description="Extra instructions added to the system prompt of every agent session in this space."
      icon="edit-document"
    >
      <form onSubmit={(event) => void save(event)}>
        <label
          for="ai-system-prompt-text"
          class="block font-medium text-ink text-ui"
        >
          Instructions for the agent
        </label>
        <p class="mt-0.5 text-ink-subtle text-ui-sm">
          Use it for how this space works, who the agent is, or rules it should always
          follow.
        </p>
        <textarea
          id="ai-system-prompt-text"
          rows="7"
          maxLength={MAX_AI_SYSTEM_PROMPT_LENGTH}
          value={prompt()}
          onInput={(event) => setPrompt(event.currentTarget.value)}
          placeholder="e.g. Always answer in French. Cite the document you used. Never change a document's sharing settings."
          class="focus-ring mt-3 w-full resize-y rounded-control border border-line bg-surface-sunken px-3 py-2 font-mono text-ink text-ui-lg leading-relaxed placeholder:text-ink-subtle max-md:p-3"
        />
        <div class="mt-3 flex flex-wrap items-center justify-between gap-3">
          <p class="text-ink-subtle text-ui-sm">
            {prompt().length.toLocaleString()} /{" "}
            {MAX_AI_SYSTEM_PROMPT_LENGTH.toLocaleString()} characters
          </p>
          <Button
            type="submit"
            disabled={saving() || prompt().trim() === storedPrompt().trim()}
            text={saving() ? "Saving…" : "Save prompt"}
          />
        </div>
      </form>
      {error() ? <p class="mt-2 text-danger-text text-ui-sm">{error()}</p> : null}
    </SettingsSection>
  );
}
