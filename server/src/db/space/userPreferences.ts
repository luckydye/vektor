import { invoke } from "#core/client.ts";
import type { SpaceStore } from "#db/client/store.ts";
import { preferenceKey, spacePreferenceNamespaces } from "#utils/spacePreferences.ts";

/**
 * A member's own preferences for a space: the `user:` namespace of the same
 * preference store, kept in rows carrying their `userId` instead of the null the
 * space's own preferences use.
 */

/** `user:` — every key these functions read and write starts with it. */
const USER_NAMESPACE_PREFIX = preferenceKey(spacePreferenceNamespaces.user, "");

export async function getUserPreferences(
  s: SpaceStore,
  userId: string,
): Promise<Record<string, string>> {
  const preferences = await invoke<Record<string, unknown>>(s, "preferences.user", {
    userId,
  });
  return Object.fromEntries(
    Object.entries(preferences)
      .filter(
        ([key, value]) =>
          key.startsWith(USER_NAMESPACE_PREFIX) && typeof value === "string",
      )
      .map(([key, value]) => [key, value as string]),
  );
}

export async function setUserPreferences(
  s: SpaceStore,
  userId: string,
  preferences: Record<string, string>,
): Promise<void> {
  const scoped = Object.fromEntries(
    Object.entries(preferences).filter(([key]) => key.startsWith(USER_NAMESPACE_PREFIX)),
  );
  if (Object.keys(scoped).length === 0) return;
  await invoke(s, "preferences.setUser", { userId, preferences: scoped }, { userId });
}
