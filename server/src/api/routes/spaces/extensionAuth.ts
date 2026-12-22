import {
  authenticateRequest,
  verifyFeatureAccess,
  verifyTokenFeature,
} from "#acl/guards.ts";
import { resolveIdentity } from "#acl/identity.ts";
import { parseJobToken } from "#acl/jobToken.ts";
import { Feature } from "#acl/permissions.ts";
import { hasFeature } from "#acl/store.ts";
import { forbiddenResponse } from "#api/http.ts";
import type { ApiContext } from "#api/server/types.ts";

export async function authorizeExtensionInstall(
  context: ApiContext,
  spaceId: string,
): Promise<string> {
  const jobTokenHeader = context.req.raw.headers.get("X-Job-Token");
  if (jobTokenHeader) {
    const parsed = parseJobToken(jobTokenHeader, spaceId);
    if (!parsed) throw forbiddenResponse("Invalid job token");
    if (!parsed.userId) {
      throw forbiddenResponse(
        "Anonymous job tokens are not allowed to install extensions",
      );
    }
    const canManage = await hasFeature(
      context.var.services.identity,
      spaceId,
      Feature.MANAGE_EXTENSIONS,
      await resolveIdentity(context.var.services.identity, parsed.userId),
    );
    if (!canManage) {
      throw forbiddenResponse(
        "Job token user does not have the manage_extensions capability",
      );
    }
    return parsed.userId;
  }

  const auth = await authenticateRequest(
    context.var.services.identity,
    context.var.credentials,
    spaceId,
  );
  if (auth.type === "user") {
    await verifyFeatureAccess(
      context.var.services.identity,
      spaceId,
      Feature.MANAGE_EXTENSIONS,
      auth.user.id,
    );
    return auth.user.id;
  }

  await verifyTokenFeature(
    context.var.services.identity,
    auth.token,
    spaceId,
    Feature.MANAGE_EXTENSIONS,
  );
  return auth.token.token.createdBy;
}
