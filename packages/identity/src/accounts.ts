import { and, eq } from "drizzle-orm";
import { NO_GROUPS, sanitizeOAuthGroups } from "./groups.ts";
import { account, user } from "./schema.ts";
import type { Claims } from "./tokens.ts";
import type { ProviderDeps, RequestIdentity } from "./types.ts";

export type StoredAccount = typeof user.$inferSelect;

export const ANONYMOUS: RequestIdentity = { user: null, session: null };

function claimString(claims: Claims, name: string): string | undefined {
  const value = claims[name];
  return typeof value === "string" && value ? value : undefined;
}

export interface ClaimSettings {
  groupsClaim: string;
  /** Hands accounts made by another sign-in to whoever the issuer says has their email. */
  linkByEmail: boolean;
}

async function accountOfSubject(
  { db }: ProviderDeps,
  issuer: string,
  sub: string,
): Promise<StoredAccount | undefined> {
  const [own] = await db().select().from(user).where(eq(user.id, sub)).$withCache();
  if (own) return own;
  const [linked] = await db()
    .select({ user })
    .from(account)
    .innerJoin(user, eq(account.userId, user.id))
    .where(and(eq(account.providerId, issuer), eq(account.accountId, sub)))
    .$withCache();
  return linked?.user;
}

/** Only accounts of another sign-in are linked, and to one subject: an issuer may give a freed address to someone else. */
async function linkSubject(
  { db, logger }: ProviderDeps,
  holder: StoredAccount,
  issuer: string,
  sub: string,
): Promise<boolean> {
  const signIns = await db().select().from(account).where(eq(account.userId, holder.id));
  const linked = signIns.find((signIn) => signIn.providerId === issuer);
  if (linked) return linked.accountId === sub;
  if (signIns.length === 0) return false;

  const now = new Date();
  // One id per account and issuer, so that two subjects arriving together cannot both be linked.
  const id = `${issuer}#${holder.id}`;
  await db()
    .insert(account)
    .values({
      id,
      accountId: sub,
      providerId: issuer,
      userId: holder.id,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing({ target: account.id });
  const [stored] = await db().select().from(account).where(eq(account.id, id));
  if (stored?.accountId !== sub) return false;
  logger.info("Linked an existing account to the issuer", { userId: holder.id });
  return true;
}

/** Brings the stored copy of an account up to date with what a verified token says; null when the token says too little to create one. */
export async function accountFromClaims(
  deps: ProviderDeps,
  claims: Claims,
  { groupsClaim, linkByEmail }: ClaimSettings,
): Promise<StoredAccount | null> {
  const { db, logger, onGroupsChanged } = deps;
  const sub = claimString(claims, "sub");
  const issuer = claimString(claims, "iss");
  if (!sub || !issuer) throw new Error("The issuer's token carries no subject or issuer");
  let existing = await accountOfSubject(deps, issuer, sub);

  const email = claimString(claims, "email")?.toLowerCase();
  if (!existing && email) {
    const [holder] = await db().select().from(user).where(eq(user.email, email));
    if (holder && holder.id !== sub) {
      const mayLink = linkByEmail && claims.email_verified !== false;
      if (!mayLink || !(await linkSubject(deps, holder, issuer, sub))) {
        logger.warn("Sign-in refused: another account has this email", {
          userId: holder.id,
          subject: sub,
        });
        return null;
      }
    }
    existing = holder;
  }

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

  const emailVerified =
    email === existing.email && claims.email_verified === undefined
      ? existing.emailVerified
      : claims.email_verified === true;
  const next: StoredAccount = {
    ...existing,
    ...(email ? { email, emailVerified } : {}),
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
  await db().update(user).set(updated).where(eq(user.id, existing.id));
  if (next.groups !== existing.groups) onGroupsChanged(existing.id);
  return updated;
}

/** An account as signed in; times are in seconds, like in tokens. */
export function signedIn(
  stored: StoredAccount,
  session: { id: string; createdAt: number; expiresAt: number },
): RequestIdentity {
  const createdAt = new Date(session.createdAt * 1000);
  return {
    user: stored,
    session: {
      id: session.id,
      userId: stored.id,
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
  settings: ClaimSettings,
): Promise<RequestIdentity> {
  const stored = await accountFromClaims(deps, claims, settings);
  if (!stored) return ANONYMOUS;
  const expiresAt = claims.exp as number;
  return signedIn(stored, {
    id: claimString(claims, "jti") ?? stored.id,
    createdAt: typeof claims.iat === "number" ? claims.iat : expiresAt,
    expiresAt,
  });
}
