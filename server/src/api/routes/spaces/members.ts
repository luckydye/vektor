import { getGroupMemberIds, getSpaceMembersWithGroups } from "#acl/directory.ts";
import { canAccess, verifyAccess } from "#acl/guards.ts";
import { Permission, ResourceType } from "#acl/permissions.ts";
import { listSpaceRoles } from "#acl/spaceRoles.ts";
import { getResourceScopedGrantees } from "#acl/store.ts";
import {
  jsonResponse,
  requireParam,
  requireUser,
  withApiErrorHandling,
} from "#api/http.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";
import { resolveProfileImage } from "#utils/gravatar.ts";

/**
 * List the members of a space with their roles
 *
 * @tag Spaces
 */
export const GET: ApiRouteHandler = (context) =>
  withApiErrorHandling(
    async () => {
      const user = requireUser(context);
      const spaceId = requireParam(context.var.params, "spaceId");

      await verifyAccess(
        context.var.services,
        spaceId,
        { type: ResourceType.SPACE, id: spaceId },
        user.id,
        Permission.VIEWER,
      );

      const canSeeEmails = await canAccess(
        context.var.services,
        spaceId,
        { type: ResourceType.SPACE, id: spaceId },
        user.id,
        Permission.EDITOR,
      );

      const permissions = await listSpaceRoles(context.var.services.authDb, spaceId);
      const { directUserIds, groupMembers } = await getSpaceMembersWithGroups(
        context.var.services,
        spaceId,
      );

      const resourceScoped = await getResourceScopedGrantees(spaceId);
      const resourceScopedUserIds = new Set([
        ...resourceScoped.userIds,
        ...(await getGroupMemberIds(context.var.services.identity, [
          ...resourceScoped.groupIds,
        ])),
      ]);

      const allUserIds = [
        ...new Set([...directUserIds, ...groupMembers.keys(), ...resourceScopedUserIds]),
      ];
      const users = await context.var.services.identity.users.getMany(allUserIds);

      const userMap = new Map(users.map((u) => [u.id, u]));

      const members = permissions
        .filter((p) => p.userId)
        .map((p) => {
          const userData = p.userId ? userMap.get(p.userId) : undefined;

          return {
            spaceId: p.resourceId,
            userId: p.userId,
            groupId: p.groupId,
            role: p.permission,
            joinedAt: p.createdAt,
            user: userData
              ? {
                  id: userData.id,
                  name: userData.name,
                  email: canSeeEmails ? userData.email : undefined,
                  image: resolveProfileImage(userData),
                }
              : undefined,
          };
        });

      const groupPermissions = permissions
        .filter((p) => p.groupId && !p.userId)
        .map((p) => ({
          spaceId: p.resourceId,
          userId: undefined,
          groupId: p.groupId,
          role: p.permission,
          joinedAt: p.createdAt,
          user: undefined,
        }));

      members.push(...groupPermissions);

      for (const [userId, userGroupIds] of groupMembers) {
        const userData = userMap.get(userId);
        if (userData) {
          for (const groupId of userGroupIds) {
            const groupPermission = permissions.find((p) => p.groupId === groupId);
            if (groupPermission) {
              members.push({
                spaceId: groupPermission.resourceId,
                userId,
                groupId,
                role: groupPermission.permission,
                joinedAt: groupPermission.createdAt,
                user: {
                  id: userData.id,
                  name: userData.name,
                  email: canSeeEmails ? userData.email : undefined,
                  image: resolveProfileImage(userData),
                },
              });
              break;
            }
          }
        }
      }

      const alreadyListedUserIds = new Set(
        members.map((m) => m.userId).filter((id): id is string => !!id),
      );
      for (const userId of resourceScopedUserIds) {
        if (alreadyListedUserIds.has(userId)) continue;
        const userData = userMap.get(userId);
        if (!userData) continue;
        members.push({
          spaceId,
          userId,
          groupId: undefined,
          role: "",
          joinedAt: userData.createdAt,
          user: {
            id: userData.id,
            name: userData.name,
            email: canSeeEmails ? userData.email : undefined,
            image: resolveProfileImage(userData),
          },
        });
      }

      return jsonResponse(members);
    },
    { fallbackMessage: "Failed to list space members" },
  );
