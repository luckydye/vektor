import { invoke } from "#core/client.ts";
import type { SpaceStore } from "#db/client/store.ts";

// Per-member preferences, so they live in the `user:` namespace of the space
// preference store and are stored against the member's own `userId`. The keys
// name the mute rather than the channel carrying it: email is what delivers a
// notification today, not what the member asked to stop hearing about.

/**
 * A document-level preference overrides the space-wide default when set;
 * otherwise the space-wide default applies. Neither set means "not muted".
 */
export async function isEmailMuted(
  s: SpaceStore,
  userId: string,
  documentId?: string,
): Promise<boolean> {
  return invoke<boolean>(s, "email.isMuted", { userId, documentId });
}

export async function getEmailMutedUserIds(
  s: SpaceStore,
  userIds: string[],
  documentId?: string,
): Promise<Set<string>> {
  if (userIds.length === 0) return new Set();

  const muted = await invoke<string[]>(s, "email.mutedUserIds", {
    userIds,
    documentId,
  });
  return new Set(muted);
}

export async function setEmailMuted(
  s: SpaceStore,
  userId: string,
  muted: boolean,
  documentId?: string,
): Promise<void> {
  await invoke(s, "email.setMuted", { userId, muted, documentId });
}

export async function deleteDocumentEmailPreferences(
  s: SpaceStore,
  documentId: string,
): Promise<void> {
  await invoke(s, "email.deleteDocumentPreferences", { documentId });
}
