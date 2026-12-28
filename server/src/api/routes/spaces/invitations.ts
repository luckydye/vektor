import { verifyAccess } from "#acl/guards.ts";
import { inviteToSpace, listSpaceInvitations } from "#acl/invitations.ts";
import {
  allPermissions,
  isPermission,
  Permission,
  ResourceType,
} from "#acl/permissions.ts";
import { listSpaceRoles } from "#acl/spaceRoles.ts";
import {
  badRequestResponse,
  jsonResponse,
  parseJsonBody,
  requireParam,
  requireUser,
  withApiErrorHandling,
} from "#api/http.ts";
import type { ApiContext, ApiRouteHandler } from "#api/server/types.ts";
import { isEmailDeliveryAvailable } from "#notifications/email.ts";
import { sendSpaceInvitationEmail } from "#notifications/invitation.ts";

async function requireOwner(context: ApiContext) {
  const user = requireUser(context);
  const spaceId = requireParam(context.var.params, "spaceId");
  await verifyAccess(
    context.var.services,
    spaceId,
    { type: ResourceType.SPACE, id: spaceId },
    user.id,
    Permission.OWNER,
  );
  return { user, spaceId };
}

/**
 * List the space's open invitations
 *
 * @tag Permissions
 */
export const GET: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const { spaceId } = await requireOwner(context);
    const { authDb, mailer } = context.var.services;
    return jsonResponse({
      invitations: await listSpaceInvitations(authDb, spaceId),
      available: isEmailDeliveryAvailable(mailer),
    });
  }, "Failed to list invitations");

/**
 * Invite somebody to the space by email
 *
 * They have no access until they accept. The address needs no account yet.
 *
 * @tag Permissions
 * @body
 */
export const POST: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const { user, spaceId } = await requireOwner(context);
    const { services } = context.var;
    if (!isEmailDeliveryAvailable(services.mailer)) {
      throw badRequestResponse("This server sends no mail, so it cannot invite");
    }

    const body = await parseJsonBody<{ email?: unknown; role?: unknown }>(
      context.req.raw,
    );
    const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
    if (!/^[^\s@]+@[^\s@]+$/.test(email)) {
      throw badRequestResponse("email must be an email address");
    }
    const role = typeof body.role === "string" ? body.role : undefined;
    if (!isPermission(role)) {
      throw badRequestResponse(`role must be one of: ${allPermissions().join(", ")}`);
    }

    const [userId = null] = await services.identity.users.idsByEmail([email]);
    const roles = await listSpaceRoles(services.authDb, spaceId);
    if (userId && roles.some((entry) => entry.userId === userId)) {
      throw badRequestResponse(`${email} is already a member of this space`);
    }

    const invitation = await inviteToSpace(services.authDb, {
      spaceId,
      email,
      userId,
      permission: role,
      invitedBy: user.id,
    });
    const emailStatus = await sendSpaceInvitationEmail(services, invitation, user);
    return jsonResponse({ invitation, emailStatus });
  }, "Failed to invite");
