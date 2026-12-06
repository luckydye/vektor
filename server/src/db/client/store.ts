import type { Platform } from "#platform/platform.ts";

export interface SpaceStore {
  readonly platform: Platform;
  readonly spaceId: string;
}

export function wakeSpaceAfterCommit(s: SpaceStore): void {
  s.platform.spaceHost.at(s.spaceId, new Date());
}

export async function openSpaceStore(
  platform: Platform,
  spaceId: string,
): Promise<SpaceStore> {
  return { platform, spaceId };
}
