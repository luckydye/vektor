import { PUBLIC_GROUP } from "#acl/permissions.ts";
import type { Platform } from "#platform/platform.ts";

export async function getUserGroups(
  platform: Platform,
  userId: string,
): Promise<string[]> {
  await platform.identity.refreshGroups(userId);

  const account = await platform.identity.users.get(userId);
  return account ? [PUBLIC_GROUP, ...account.groups] : [];
}
