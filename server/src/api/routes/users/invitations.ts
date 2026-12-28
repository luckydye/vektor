import { listInvitationsFor } from "#acl/invitations.ts";
import { jsonResponse, requireUser, withApiErrorHandling } from "#api/http.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";
import { listIndexedSpaces } from "#db/spaceIndex.ts";

/**
 * List the spaces the caller is invited to
 *
 * @tag Users
 * @query id The invitation a mail linked to, listed even if the caller's address is not verified.
 */
export const GET: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const user = requireUser(context);
    const { authDb, identity } = context.var.services;

    const invitations = await listInvitationsFor(
      authDb,
      user,
      new URL(context.req.url).searchParams.get("id"),
    );
    const [spaces, inviters] = await Promise.all([
      listIndexedSpaces(
        authDb,
        invitations.map(({ spaceId }) => spaceId),
      ),
      identity.users.getMany(invitations.map(({ invitedBy }) => invitedBy)),
    ]);

    return jsonResponse({
      invitations: invitations.flatMap(({ id, spaceId, permission, invitedBy }) => {
        const space = spaces.find((candidate) => candidate.spaceId === spaceId);
        const inviter = inviters.find((candidate) => candidate.id === invitedBy);
        if (!space) return [];
        return {
          id,
          role: permission,
          invitedBy: inviter?.name || inviter?.email || null,
          space: {
            id: spaceId,
            name: space.name,
            slug: space.slug,
            color: space.preferences.brandColor,
            logoSvg: space.preferences.logoSvg,
          },
        };
      }),
    });
  }, "Failed to list invitations");
