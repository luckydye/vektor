import { spaceCreationRejection } from "#acl/identity.ts";
import {
  forbiddenResponse,
  jsonResponse,
  requireParam,
  requireUser,
  withApiErrorHandling,
} from "#api/http.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";
import { spaceSlugProblem } from "#spaces/spaces.ts";

/**
 * Whether a new space could have a slug
 *
 * Only for callers who may create a space.
 *
 * @tag Spaces
 * @param slug The slug to check.
 * @response #/components/schemas/SpaceSlugCheck
 */
export const GET: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const user = requireUser(context);
    const rejection = await spaceCreationRejection(context.var.services, user.id);
    if (rejection) throw forbiddenResponse(rejection);

    const slug = requireParam(context.var.params, "slug");
    return jsonResponse({
      problem: await spaceSlugProblem(context.var.services.authDb, slug),
    });
  }, "Failed to check slug");
