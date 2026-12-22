import { findUserSpaceBySlug, listUserSpaces } from "#acl/spaceAccess.ts";
import type { AccessServices } from "#services/services.ts";

export const LAST_VISITED_SPACE_KEY = "lastVisitedSpace";

export async function resolveActiveSpaceSlug(
  services: AccessServices,
  userId: string | undefined,
  lastVisitedSlug: string | undefined,
): Promise<string | null> {
  if (lastVisitedSlug) {
    const lastVisited = await findUserSpaceBySlug(
      services,
      userId ?? "",
      lastVisitedSlug,
    );
    if (lastVisited) return lastVisited.slug;
  }
  const userSpaces = await listUserSpaces(services, userId ?? "");
  return userSpaces[0]?.slug ?? null;
}
