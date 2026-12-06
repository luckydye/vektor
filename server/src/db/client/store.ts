/**
 * A handle to one space. Space data lives in the Rust core; the handle carries
 * the platform and space id so calls do not have to pass both separately.
 */

import type { Platform } from "#platform/platform.ts";

export interface SpaceStore {
  readonly platform: Platform;
  readonly spaceId: string;
}

/** Wake the space's background pass, which is how queued work is picked up. */
export function wakeSpaceAfterCommit(s: SpaceStore): void {
  s.platform.spaceHost.at(s.spaceId, new Date());
}

export async function openSpaceStore(
  platform: Platform,
  spaceId: string,
): Promise<SpaceStore> {
  return { platform, spaceId };
}
