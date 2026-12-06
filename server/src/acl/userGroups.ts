import { eq } from "drizzle-orm";
import { ensureFreshGroups } from "#acl/idpSync.ts";
import { GROUP_NAME_PATTERN, PUBLIC_GROUP } from "#acl/permissions.ts";
import { getAuthDb } from "#db/client/db.ts";
import { one } from "#db/client/query.ts";
import { user } from "#db/schema/auth.ts";
import type { Platform } from "#platform/platform.ts";

export async function getUserGroups(
  platform: Platform,
  userId: string,
): Promise<string[]> {
  const authDb = getAuthDb(platform);
  if (!authDb) {
    return [PUBLIC_GROUP];
  }

  await ensureFreshGroups(platform, userId);

  const userRecord = await one(authDb.select().from(user).where(eq(user.id, userId)));
  if (!userRecord) return [];

  const groups = [PUBLIC_GROUP];

  if (userRecord.groups) {
    try {
      const userGroups = JSON.parse(userRecord.groups);
      if (Array.isArray(userGroups)) {
        groups.push(
          ...userGroups.filter(
            (g): g is string => typeof g === "string" && GROUP_NAME_PATTERN.test(g),
          ),
        );
      }
    } catch {}
  }

  return groups;
}
