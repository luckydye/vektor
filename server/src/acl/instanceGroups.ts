import { GROUP_NAME_PATTERN, PUBLIC_GROUP } from "@vektorapp/identity/groups";
import { config } from "#config";

function configuredGroups(raw: string | undefined): string[] | null {
  const configured = raw?.trim();
  if (!configured) return null;

  return configured
    .split(",")
    .map((group) => group.trim())
    .filter((group) => group !== PUBLIC_GROUP && GROUP_NAME_PATTERN.test(group));
}

export function spaceCreationGroups(): string[] | null {
  return configuredGroups(config().SPACE_CREATION_GROUPS);
}

export function adminGroups(): string[] {
  return configuredGroups(config().ADMIN_GROUPS) ?? [];
}

export function adminGroupsIn(groups: readonly string[]): string[] {
  const admins = adminGroups();
  if (admins.length === 0) return [];
  return admins.filter((group) => groups.includes(group));
}
