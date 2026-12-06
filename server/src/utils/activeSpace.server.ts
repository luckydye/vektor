import { findUserSpaceBySlug, listUserSpaces } from "#db/space/spaces.ts";
import type { Platform } from "#platform/platform.ts";

export const LAST_VISITED_SPACE_KEY = "lastVisitedSpace";

export async function resolveActiveSpaceSlug(
  platform: Platform,
  userId: string | undefined,
  lastVisitedSlug: string | undefined,
): Promise<string | null> {
  if (lastVisitedSlug) {
    const lastVisited = await findUserSpaceBySlug(
      platform,
      userId ?? "",
      lastVisitedSlug,
    );
    if (lastVisited) return lastVisited.slug;
  }
  const userSpaces = await listUserSpaces(platform, userId ?? "");
  return userSpaces[0]?.slug ?? null;
}
