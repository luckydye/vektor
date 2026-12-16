import type { Platform } from "#platform/platform.ts";

const SHELL_SNAPSHOT_PREFIX = "shell-snapshots";

export function shellSnapshotKey(sessionId: string): string {
  return `${SHELL_SNAPSHOT_PREFIX}/${sessionId}.gz`;
}

export async function readShellSnapshot(
  platform: Platform,
  spaceId: string,
  sessionId: string,
): Promise<string | null> {
  const body = await platform.blobStore.read(spaceId, shellSnapshotKey(sessionId));
  return body ? body.toString("base64") : null;
}

export async function writeShellSnapshot(
  platform: Platform,
  spaceId: string,
  sessionId: string,
  snapshot: string,
): Promise<void> {
  await platform.blobStore.put(
    spaceId,
    shellSnapshotKey(sessionId),
    Buffer.from(snapshot, "base64"),
    "application/gzip",
  );
}

export async function deleteShellSnapshot(
  platform: Platform,
  spaceId: string,
  sessionId: string,
): Promise<void> {
  await platform.blobStore.delete(spaceId, shellSnapshotKey(sessionId));
}
