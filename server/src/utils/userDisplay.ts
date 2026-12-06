import { t } from "#utils/lang.ts";

export interface DisplayUser {
  id?: string | null;
  name?: string | null;
  email?: string | null;
  image?: string | null;
}

interface Membership {
  userId?: string;
  user?: DisplayUser | null;
}

export function findMemberUser(
  members: readonly Membership[] | null | undefined,
  userId: string | null | undefined,
): DisplayUser | undefined {
  if (!userId) return undefined;
  return members?.find((member) => member.userId === userId)?.user ?? undefined;
}

export function userDisplayName(
  user: DisplayUser | null | undefined,
  userId: string | null | undefined,
  lang: string,
): string {
  return user?.name || user?.email || userId || t("Unknown user", lang);
}
