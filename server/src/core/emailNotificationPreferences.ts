import { invoke } from "#core/client.ts";
import type { SpaceStore } from "#db/client/store.ts";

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
