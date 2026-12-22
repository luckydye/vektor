import type { Identity } from "@vektorapp/identity";
import { PUBLIC_GROUP, ResourceType } from "#acl/permissions.ts";
import { getUserGroups } from "#acl/userGroups.ts";
import { invoke } from "#core/client.ts";
import { resolveProfileImage } from "#utils/gravatar.ts";

interface GroupPeer {
  id: string;
  name: string;
  email: string;
  image: string | null;
}

export async function getGroupMemberIds(
  identity: Identity,
  groupIds: readonly string[],
): Promise<Set<string>> {
  const rows = await identity.users.inGroups(groupIds);
  return new Set(rows.map((row) => row.id));
}

export async function getUsersInSharedGroups(
  identity: Identity,
  userId: string,
): Promise<GroupPeer[]> {
  const groups = (await getUserGroups(identity, userId)).filter(
    (g) => g !== PUBLIC_GROUP,
  );
  const peers = await identity.users.inGroups(groups);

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
  identity: Identity,
  userId?: string,
): Promise<string | undefined> {
  if (!userId) return undefined;
  try {
    const record = await identity.users.get(userId);
    return record?.name || record?.email || undefined;
  } catch {
    return undefined;
  }
}

export async function countSpaceMembers(
  identity: Identity,
  spaceId: string,
): Promise<number> {
  const memberIds = await getSpaceMemberIds(identity, spaceId);
  return memberIds.size;
}

export async function getSpaceMemberIds(
  identity: Identity,
  spaceId: string,
): Promise<Set<string>> {
  const grantees = await invoke(spaceId, "acl.spaceGrantees");

  const memberIds = new Set<string>(grantees.userIds);

  for (const memberId of await getGroupMemberIds(identity, grantees.groupIds)) {
    memberIds.add(memberId);
  }

  return memberIds;
}

export async function getSpaceMembersWithGroups(
  identity: Identity,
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

  for (const member of await identity.users.inGroups(groupsToCheck)) {
    if (!directUserIds.has(member.id)) {
      groupMembers.set(member.id, member.groups);
    }
  }

  return { directUserIds, groupMembers, groupsToCheck };
}
