import { and, eq, or } from "drizzle-orm";
import { resolveGranteeName } from "#acl/directory.ts";
import { highestPermission, type Permission } from "#acl/permissions.ts";
import { grantSpaceRole, listSpaceRoles } from "#acl/spaceRoles.ts";
import type { Database } from "#db/client/connection.ts";
import { many, one } from "#db/client/query.ts";
import { spaceInvitation } from "#db/schema/spaceAccess.ts";
import type { AccessServices } from "#services/services.ts";

export type SpaceInvitation = typeof spaceInvitation.$inferSelect;

/** The account an invitation is held against. */
export interface Invitee {
  id: string;
  email: string;
  emailVerified: boolean;
}

/** Inviting an address again changes its open invitation, whose earlier links keep working. */
export async function inviteToSpace(
  authDb: Database,
  invitation: Pick<
    SpaceInvitation,
    "spaceId" | "email" | "userId" | "permission" | "invitedBy"
  >,
): Promise<SpaceInvitation> {
  const { userId, permission, invitedBy } = invitation;
  const createdAt = new Date();
  const [written] = await authDb
    .insert(spaceInvitation)
    .values({ ...invitation, id: crypto.randomUUID(), createdAt })
    .onConflictDoUpdate({
      target: [spaceInvitation.spaceId, spaceInvitation.email],
      set: { userId, permission, invitedBy, createdAt },
    })
    .returning();
  if (!written) throw new Error("The invitation was not stored");
  return written;
}

export function listSpaceInvitations(
  authDb: Database,
  spaceId: string,
): Promise<SpaceInvitation[]> {
  return many(
    authDb.select().from(spaceInvitation).where(eq(spaceInvitation.spaceId, spaceId)),
  );
}

const addressedTo = ({ id, email }: Invitee) =>
  or(eq(spaceInvitation.userId, id), eq(spaceInvitation.email, email.toLowerCase()));

/** An unverified address proves nothing by itself, so its owner also has to know the ID from the mail. */
export async function listInvitationsFor(
  authDb: Database,
  invitee: Invitee,
  knownId: string | null,
): Promise<SpaceInvitation[]> {
  const addressed = await many(
    authDb.select().from(spaceInvitation).where(addressedTo(invitee)),
  );
  return addressed.filter(
    ({ id, userId }) => invitee.emailVerified || userId === invitee.id || id === knownId,
  );
}

/** Removes an invitation, so that of two answers at once only one gets it. */
export function withdrawInvitation(
  authDb: Database,
  spaceId: string,
  id: string,
  invitee?: Invitee,
): Promise<SpaceInvitation | undefined> {
  return one(
    authDb
      .delete(spaceInvitation)
      .where(
        and(
          eq(spaceInvitation.spaceId, spaceId),
          eq(spaceInvitation.id, id),
          invitee && addressedTo(invitee),
        ),
      )
      .returning(),
  );
}

/** Turns an invitation into the role it offers, unless the person got a stronger one meanwhile. */
export async function acceptInvitation(
  { authDb, identity }: AccessServices,
  spaceId: string,
  id: string,
  invitee: Invitee,
): Promise<boolean> {
  const invitation = await withdrawInvitation(authDb, spaceId, id, invitee);
  if (!invitation) return false;

  const held = (await listSpaceRoles(authDb, spaceId)).filter(
    ({ userId }) => userId === invitee.id,
  );
  await grantSpaceRole(
    authDb,
    spaceId,
    { userId: invitee.id, targetName: await resolveGranteeName(identity, invitee.id) },
    highestPermission([
      invitation.permission,
      ...held.map(({ permission }) => permission),
    ]) as Permission,
    { userId: invitation.invitedBy },
  );
  return true;
}
