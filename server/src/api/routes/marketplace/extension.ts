import {
  jsonResponse,
  requireParam,
  requireUser,
  withApiErrorHandling,
} from "#api/http.ts";
import { registryErrorResponse } from "#api/routes/marketplace/errors.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";
import { absolutizeListing, fetchRegistryExtension } from "#extensions/registry.ts";

export const GET: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    requireUser(context);
    const extensionId = requireParam(context.var.params, "extensionId");

    try {
      return jsonResponse(
        absolutizeListing(
          await fetchRegistryExtension(context.var.platform.fetch, extensionId),
        ),
      );
    } catch (error) {
      return registryErrorResponse(error);
    }
  }, "Failed to load the extension listing");
