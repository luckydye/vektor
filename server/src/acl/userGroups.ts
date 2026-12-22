import type { Identity } from "@vektorapp/identity";
import { PUBLIC_GROUP } from "#acl/permissions.ts";

export async function getUserGroups(
  identity: Identity,
  userId: string,
): Promise<string[]> {
  await identity.refreshGroups(userId);

  const account = await identity.users.get(userId);
  return account ? [PUBLIC_GROUP, ...account.groups] : [];
}
