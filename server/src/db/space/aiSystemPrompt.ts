import { invoke } from "#core/client.ts";
import type { SpaceStore } from "#db/client/store.ts";
import { spacePreferenceKeys } from "#utils/spacePreferences.ts";

/** The instructions a space adds to every agent session's system prompt. */
export async function getSpaceSystemPrompt(
  store: SpaceStore,
): Promise<string | undefined> {
  const value = await invoke<string | null>(store, "preferences.get", {
    key: spacePreferenceKeys.aiSystemPrompt,
  });
  return value?.trim() || undefined;
}
