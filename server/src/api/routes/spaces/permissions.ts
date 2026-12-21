import { sql } from "drizzle-orm";
import { PermissionDeniedError } from "#acl/errors.ts";
import { verifyAccess } from "#acl/guards.ts";
import {
  allFeatures,
  allPermissions,
  isFeature,
  isPermission,
  isResourceType,
  Permission,
  ResourceType,
} from "#acl/permissions.ts";
import { writeRolePermission } from "#acl/roleWrites.ts";
import {
  denyFeature,
  grantFeature,
  listAllRolePermissions,
  listFeaturePermissions,
  listPermissions,
  revokeFeature,
} from "#acl/store.ts";
import {
  badRequestResponse,
  errorResponse,
  forbiddenResponse,
  jsonResponse,
  parseJsonBody,
  requireParam,
  requireUser,
  withApiErrorHandling,
} from "#api/http.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";
import { getAuthDb } from "#db/client/db.ts";
import { one } from "#db/client/query.ts";

import { user as userTable } from "#db/schema/auth.ts";
import type { Platform } from "#platform/platform.ts";

/**
 * List the space's roles and feature overrides
 *
 * @tag Permissions
 * @query type Which entries to list.
 */
export const GET: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const user = requireUser(context);
    const spaceId = requireParam(context.var.params, "spaceId");

    const searchParams = new URL(context.req.url).searchParams;
    const typeFilter = searchParams.get("type") || "all";
    const resourceType =
      (searchParams.get("resourceType") as ResourceType) || ResourceType.SPACE;
    const resourceId = searchParams.get("resourceId") || spaceId;
    const allResources = searchParams.get("allResources") === "true";
    const store = { platform: context.var.platform, spaceId };

    await verifyAccess(
      store.platform,
      spaceId,
      { type: ResourceType.SPACE, id: spaceId },
      user.id,
      allResources ? Permission.OWNER : Permission.EDITOR,
    );

    const permissions: Array<{ type: string; permission: unknown }> = [];

    if (typeFilter === "all" || typeFilter === "role") {
      const rolePermissions = allResources
        ? await listAllRolePermissions(store)
        : await listPermissions(store, resourceType, resourceId);
      permissions.push(
        ...rolePermissions.map((p) => ({
          type: "role" as const,
          permission: p,
        })),
      );
    }

    if (typeFilter === "all" || typeFilter === "feature") {
      const featurePermissions = await listFeaturePermissions(store);
      permissions.push(
        ...featurePermissions.map((p) => ({
          type: "feature" as const,
          permission: p,
        })),
      );
    }

    return jsonResponse({ permissions });
  }, "Failed to list permissions");

const ROLE_ACTIONS: readonly string[] = ["grant", "revoke"];
const FEATURE_ACTIONS: readonly string[] = ["grant", "deny", "revoke"];

async function isSpaceOwner(
  platform: Platform,
  spaceId: string,
  userId: string,
): Promise<boolean> {
  try {
    await verifyAccess(
      platform,
      spaceId,
      { type: ResourceType.SPACE, id: spaceId },
      userId,
      Permission.OWNER,
    );
    return true;
  } catch (error) {
    if (error instanceof PermissionDeniedError) return false;
    throw error;
  }
}

/**
 * Grant, deny or revoke a permission
 *
 * @tag Permissions
 * @body
 */
export const POST: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const user = requireUser(context);
    const spaceId = requireParam(context.var.params, "spaceId");

    const body = (await parseJsonBody(context.req.raw)) as Record<string, unknown>;
    const type = typeof body.type === "string" ? body.type : undefined;
    const roleOrFeature =
      typeof body.roleOrFeature === "string" ? body.roleOrFeature : undefined;
    let userId = typeof body.userId === "string" ? body.userId : undefined;
    const email =
      typeof body.email === "string" && body.email.trim() ? body.email.trim() : undefined;
    const groupId = typeof body.groupId === "string" ? body.groupId : undefined;
    const action = typeof body.action === "string" ? body.action : undefined;
    const resourceType =
      typeof body.resourceType === "string" ? body.resourceType : undefined;
    const resourceId = typeof body.resourceId === "string" ? body.resourceId : undefined;

    if (type !== "role" && type !== "feature") {
      throw badRequestResponse("type must be 'role' or 'feature'");
    }

    const allowedActions = type === "role" ? ROLE_ACTIONS : FEATURE_ACTIONS;
    if (!action || !allowedActions.includes(action)) {
      throw badRequestResponse(`action must be one of: ${allowedActions.join(", ")}`);
    }

    if (resourceType !== undefined && !isResourceType(resourceType)) {
      throw badRequestResponse(
        `resourceType must be one of: ${Object.values(ResourceType).join(", ")}`,
      );
    }

    const targetResourceType = resourceType ?? ResourceType.SPACE;

    await verifyAccess(
      context.var.platform,
      spaceId,
      { type: ResourceType.SPACE, id: spaceId },
      user.id,
      type === "role" ? Permission.EDITOR : Permission.OWNER,
    );
    const callerIsOwner =
      type === "role" && (await isSpaceOwner(context.var.platform, spaceId, user.id));

    const granteeIdentifierCount = [userId, email, groupId].filter(Boolean).length;
    if (granteeIdentifierCount === 0) {
      throw badRequestResponse("Either userId, email, or groupId is required");
    }
    if (granteeIdentifierCount > 1) {
      throw badRequestResponse("Only one of userId, email, or groupId may be provided");
    }

    if (!userId && !groupId && email) {
      const authDb = getAuthDb(context.var.platform);
      const match = await one(
        authDb
          .select({ id: userTable.id })
          .from(userTable)
          .where(sql`lower(${userTable.email}) = ${email.toLowerCase()}`),
      );
      if (!match) {
        throw errorResponse(`No user found with email "${email}"`, 404);
      }
      userId = match.id;
    }

    const grantee = { userId, groupId };

    if (type === "role") {
      if (!isPermission(roleOrFeature)) {
        throw badRequestResponse(
          `roleOrFeature must be one of: ${allPermissions().join(", ")}`,
        );
      }

      const targetResourceId = resourceId || spaceId;
      const resultingRole = action === "grant" ? roleOrFeature : undefined;

      if (
        resultingRole === Permission.OWNER &&
        targetResourceType !== ResourceType.SPACE
      ) {
        throw badRequestResponse("owner can only be granted on the space itself");
      }

      const result = await writeRolePermission(context.var.platform, {
        spaceId,
        resourceType: targetResourceType,
        resourceId: targetResourceId,
        grantee,
        role: resultingRole,
        actorUserId: user.id,
        actorIsOwner: callerIsOwner,
      });

      if (result.outcome === "needs-owner") throw forbiddenResponse();
      if (result.outcome === "last-owner") {
        throw badRequestResponse("A space must have at least one owner");
      }
      return result.outcome === "granted"
        ? jsonResponse({ permission: result.entry })
        : jsonResponse({ success: true });
    }

    if (!isFeature(roleOrFeature)) {
      throw badRequestResponse(
        `roleOrFeature must be one of: ${allFeatures().join(", ")}`,
      );
    }

    if (action === "grant") {
      const entry = await grantFeature(
        context.var.platform,
        spaceId,
        roleOrFeature,
        grantee,
        user.id,
      );
      return jsonResponse({ permission: entry });
    }

    if (action === "deny") {
      const entry = await denyFeature(
        context.var.platform,
        spaceId,
        roleOrFeature,
        grantee,
        user.id,
      );
      return jsonResponse({ permission: entry });
    }

    await revokeFeature(context.var.platform, spaceId, roleOrFeature, grantee, user.id);
    return jsonResponse({ success: true });
  }, "Failed to update permissions");
