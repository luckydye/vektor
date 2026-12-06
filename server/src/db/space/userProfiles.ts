import { invoke } from "#core/client.ts";
import type { SpaceStore } from "#db/client/store.ts";
import { preferenceKey, spacePreferenceNamespaces } from "#utils/spacePreferences.ts";

// What the agent has worked out about a member: written only by the agent, and
// read from the row carrying that member's `userId`. A request setting
// `ai:user_profile` writes the space's row instead, which nothing reads.
const PROFILE_KEY = preferenceKey(spacePreferenceNamespaces.ai, "user_profile");

export async function getUserProfile(
  s: SpaceStore,
  userId: string,
): Promise<string | null> {
  return invoke<string | null>(s, "preferences.profile", {
    userId,
    key: PROFILE_KEY,
  });
}

export async function setUserProfile(
  s: SpaceStore,
  userId: string,
  profile: string,
): Promise<void> {
  await invoke(s, "preferences.setProfile", { userId, profile }, { userId });
}
