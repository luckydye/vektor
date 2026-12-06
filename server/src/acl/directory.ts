import { eq, like, or } from "drizzle-orm";
import { GROUP_NAME_PATTERN, PUBLIC_GROUP, ResourceType } from "#acl/permissions.ts";
import { getUserGroups } from "#acl/userGroups.ts";
import { invoke } from "#core/client.ts";
import { getAuthDb } from "#db/client/db.ts";
import { many, one } from "#db/client/query.ts";
import { user } from "#db/schema/auth.ts";
import type { Platform } from "#platform/platform.ts";
import { resolveProfileImage } from "#utils/gravatar.ts";

export interface GroupPeer {
  id: string;
  name: string;
  email: string;
  image: string | null;
}

interface GroupMemberRow {
  id: string;
  name: string;
  email: string;
  image: string | null;
  groups: string[];
}

async function usersInGroups(
  platform: Platform,
  groupIds: readonly string[],
): Promise<GroupMemberRow[]> {
  const authDb = getAuthDb(platform);
  if (!authDb || groupIds.length === 0) return [];

  const rows = await many(
    authDb
      .select({
        id: user.id,
        name: user.name,
        email: user.email,
        image: user.image,
        groups: user.groups,
      })
      .from(user)
      .where(or(...groupIds.map((groupId) => like(user.groups, `%"${groupId}"%`)))),
  );

  const wanted = new Set(groupIds);

  return rows.flatMap((row) => {
    let carried: string[] = [];
    try {
      const parsed = row.groups ? JSON.parse(row.groups) : [];
      if (Array.isArray(parsed)) {
        carried = parsed.filter(
          (g): g is string =>
            typeof g === "string" && GROUP_NAME_PATTERN.test(g) && wanted.has(g),
        );
      }
    } catch {
      return [];
    }
    if (carried.length === 0) return [];
    return [{ ...row, groups: carried }];
  });
}

export async function getGroupMemberIds(
  platform: Platform,
  groupIds: readonly string[],
): Promise<Set<string>> {
  const rows = await usersInGroups(platform, groupIds);
  return new Set(rows.map((row) => row.id));
}

export async function getUsersInSharedGroups(
  platform: Platform,
  userId: string,
): Promise<GroupPeer[]> {
  const groups = (await getUserGroups(platform, userId)).filter(
    (g) => g !== PUBLIC_GROUP,
  );
  const peers = await usersInGroups(platform, groups);

  return peers
    .filter((row) => row.id !== userId)
    .map(({ id, name, email, image }) => ({
      id,
      name,
      email,
      image: resolveProfileImage({ email, image }),
    }));
}

export async function resolveGranteeName(
  platform: Platform,
  userId?: string,
): Promise<string | undefined> {
  if (!userId) return undefined;
  const authDb = getAuthDb(platform);
  if (!authDb) return undefined;
  try {
    const record = await one(
      authDb
        .select({ name: user.name, email: user.email })
        .from(user)
        .where(eq(user.id, userId)),
    );
    return record?.name || record?.email || undefined;
  } catch {
    return undefined;
  }
}

export async function countSpaceMembers(
  platform: Platform,
  spaceId: string,
): Promise<number> {
  const memberIds = await getSpaceMemberIds(platform, spaceId);
  return memberIds.size;
}

export async function getSpaceMemberIds(
  platform: Platform,
  spaceId: string,
): Promise<Set<string>> {
  const grantees = await invoke<{ userIds: string[]; groupIds: string[] }>(
    spaceId,
    "acl.spaceGrantees",
  );

  const memberIds = new Set<string>(grantees.userIds);

  for (const memberId of await getGroupMemberIds(platform, grantees.groupIds)) {
    memberIds.add(memberId);
  }

  return memberIds;
}

export async function getSpaceMembersWithGroups(
  platform: Platform,
  spaceId: string,
): Promise<{
  directUserIds: Set<string>;
  groupMembers: Map<string, string[]>;
  groupsToCheck: string[];
}> {
  const results = await invoke<Array<{ userId?: string; groupId?: string }>>(
    spaceId,
    "access.list",
    { resourceType: ResourceType.SPACE, resourceId: spaceId },
  );

  const directUserIds = new Set<string>();
  const groupsToCheck: string[] = [];

  for (const entry of results) {
    if (entry.userId) {
      directUserIds.add(entry.userId);
    }
    if (entry.groupId) {
      groupsToCheck.push(entry.groupId);
    }
  }

  const groupMembers = new Map<string, string[]>();

  for (const member of await usersInGroups(platform, groupsToCheck)) {
    if (!directUserIds.has(member.id)) {
      groupMembers.set(member.id, member.groups);
    }
  }

  return { directUserIds, groupMembers, groupsToCheck };
}
