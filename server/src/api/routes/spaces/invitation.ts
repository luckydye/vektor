import { isAccessDenied, verifyAccess } from "#acl/guards.ts";
import { acceptInvitation, withdrawInvitation } from "#acl/invitations.ts";
import { Permission, ResourceType } from "#acl/permissions.ts";
import {
  notFoundResponse,
  requireParam,
  requireUser,
  successResponse,
  withApiErrorHandling,
} from "#api/http.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";

/**
 * Accept an invitation to the space
 *
 * @tag Permissions
 */
export const POST: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const user = requireUser(context);
    const spaceId = requireParam(context.var.params, "spaceId");
    const id = requireParam(context.var.params, "invitationId");

    if (!(await acceptInvitation(context.var.services, spaceId, id, user))) {
      throw notFoundResponse("Invitation");
    }
    return successResponse();
  }, "Failed to accept the invitation");

/**
 * Decline or withdraw an invitation
 *
 * Open to the person invited and to owners of the space.
 *
 * @tag Permissions
 */
export const DELETE: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const user = requireUser(context);
    const spaceId = requireParam(context.var.params, "spaceId");
    const id = requireParam(context.var.params, "invitationId");
    const { services } = context.var;

    if (await withdrawInvitation(services.authDb, spaceId, id, user)) {
      return successResponse();
    }

    try {
      await verifyAccess(
        services,
        spaceId,
        { type: ResourceType.SPACE, id: spaceId },
        user.id,
        Permission.OWNER,
      );
    } catch (error) {
      if (isAccessDenied(error)) throw notFoundResponse("Invitation");
      throw error;
    }
    if (!(await withdrawInvitation(services.authDb, spaceId, id))) {
      throw notFoundResponse("Invitation");
    }
    return successResponse();
  }, "Failed to remove the invitation");
