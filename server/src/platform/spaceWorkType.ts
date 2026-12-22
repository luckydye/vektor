import type { Platform } from "#platform/platform.ts";

export interface SpaceWork {
  name: string;
  run(platform: Platform, spaceId: string, now: Date): Promise<void>;
  nextAt(platform: Platform, spaceId: string, now: Date): Promise<Date | null>;
}
