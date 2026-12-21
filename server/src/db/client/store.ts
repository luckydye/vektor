import type { Platform } from "#platform/platform.ts";

export interface SpaceStore {
  readonly platform: Platform;
  readonly spaceId: string;
}
