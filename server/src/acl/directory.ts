import { PUBLIC_GROUP, ResourceType } from "#acl/permissions.ts";
import { getUserGroups } from "#acl/userGroups.ts";
import { invoke } from "#core/client.ts";
import type { Platform } from "#platform/platform.ts";
import { resolveProfileImage } from "#utils/gravatar.ts";

interface GroupPeer {
  id: string;
  name: string;
  email: string;
  image: string | null;
}

export async function getGroupMemberIds(
  platform: Platform,
  groupIds: readonly string[],
): Promise<Set<string>> {
  const rows = await platform.identity.users.inGroups(groupIds);
  return new Set(rows.map((row) => row.id));
}

export async function getUsersInSharedGroups(
  platform: Platform,
  userId: string,
): Promise<GroupPeer[]> {
  const groups = (await getUserGroups(platform, userId)).filter(
    (g) => g !== PUBLIC_GROUP,
  );
  const peers = await platform.identity.users.inGroups(groups);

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
  try {
    const record = await platform.identity.users.get(userId);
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
  const grantees = await invoke(spaceId, "acl.spaceGrantees");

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
  const results = await invoke(spaceId, "access.list", {
    resourceType: ResourceType.SPACE,
    resourceId: spaceId,
  });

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

  for (const member of await platform.identity.users.inGroups(groupsToCheck)) {
    if (!directUserIds.has(member.id)) {
      groupMembers.set(member.id, member.groups);
    }
  }

  return { directUserIds, groupMembers, groupsToCheck };
}
