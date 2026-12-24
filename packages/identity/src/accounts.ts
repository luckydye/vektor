import { eq } from "drizzle-orm";
import { NO_GROUPS, sanitizeOAuthGroups } from "./groups.ts";
import { user } from "./schema.ts";
import type { Claims } from "./tokens.ts";
import type { ProviderDeps, RequestIdentity } from "./types.ts";

export type StoredAccount = typeof user.$inferSelect;

export const ANONYMOUS: RequestIdentity = { user: null, session: null };

function claimString(claims: Claims, name: string): string | undefined {
  const value = claims[name];
  return typeof value === "string" && value ? value : undefined;
}

/** Brings the stored copy of an account up to date with what a verified token says; null when the token says too little to create one. */
export async function accountFromClaims(
  { db, logger, onGroupsChanged }: ProviderDeps,
  claims: Claims,
  groupsClaim: string,
): Promise<StoredAccount | null> {
  const sub = claimString(claims, "sub");
  if (!sub) throw new Error("The issuer's token carries no subject");
  const [existing] = await db()
    .select()
    .from(user)
    .where(eq(user.id, sub))
    .$withCache();

  const email = claimString(claims, "email");
  const groups = sanitizeOAuthGroups(claims[groupsClaim]);
  const now = new Date();

  if (!existing) {
    if (!email) {
      logger.warn(
        "The issuer's token carries no email claim; sign in through the browser first, or add the email scope",
        { userId: sub },
      );
      return null;
    }
    const row: StoredAccount = {
      id: sub,
      email,
      name:
        claimString(claims, "name") ?? claimString(claims, "preferred_username") ?? email,
      emailVerified: claims.email_verified === true,
      image: claimString(claims, "picture") ?? null,
      groups: groups ?? NO_GROUPS,
      createdAt: now,
      updatedAt: now,
    };
    await db().insert(user).values(row).onConflictDoNothing({ target: user.id });
    return row;
  }

  const next: StoredAccount = {
    ...existing,
    ...(email ? { email, emailVerified: claims.email_verified === true } : {}),
    name:
      claimString(claims, "name") ??
      claimString(claims, "preferred_username") ??
      existing.name,
    image: claimString(claims, "picture") ?? existing.image,
    groups: groups ?? existing.groups,
  };
  const changed =
    next.email !== existing.email ||
    next.emailVerified !== existing.emailVerified ||
    next.name !== existing.name ||
    next.image !== existing.image ||
    next.groups !== existing.groups;
  if (!changed) return existing;
  const updated = { ...next, updatedAt: now };
  await db().update(user).set(updated).where(eq(user.id, sub));
  if (next.groups !== existing.groups) onGroupsChanged(sub);
  return updated;
}

/** An account as signed in; times are in seconds, like in tokens. */
export function signedIn(
  account: StoredAccount,
  session: { id: string; createdAt: number; expiresAt: number },
): RequestIdentity {
  const createdAt = new Date(session.createdAt * 1000);
  return {
    user: account,
    session: {
      id: session.id,
      userId: account.id,
      token: session.id,
      expiresAt: new Date(session.expiresAt * 1000),
      createdAt,
      updatedAt: createdAt,
      ipAddress: null,
      userAgent: null,
    },
  };
}

/** For requests that carry their token each time, so there is no session to keep. */
export async function identityFromClaims(
  deps: ProviderDeps,
  claims: Claims,
  groupsClaim: string,
): Promise<RequestIdentity> {
  const account = await accountFromClaims(deps, claims, groupsClaim);
  if (!account) return ANONYMOUS;
  const expiresAt = claims.exp as number;
  return signedIn(account, {
    id: claimString(claims, "jti") ?? account.id,
    createdAt: typeof claims.iat === "number" ? claims.iat : expiresAt,
    expiresAt,
  });
}
