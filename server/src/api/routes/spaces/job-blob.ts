import { verifyAccess } from "#acl/guards.ts";
import { Permission, ResourceType } from "#acl/permissions.ts";
import {
  notFoundResponse,
  requireParam,
  requireUser,
  withApiErrorHandling,
} from "#api/http.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";
import { readBlob } from "#jobs/outputBlobs.ts";
import { servedFileSecurityHeaders } from "#utils/csp.ts";

/**
 * Get a job output blob
 *
 * @tag Jobs
 */
export const GET: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const user = requireUser(context);
    const spaceId = requireParam(context.var.params, "spaceId");
    const blobId = requireParam(context.var.params, "blobId");

    await verifyAccess(
      context.var.platform,
      spaceId,
      { type: ResourceType.SPACE, id: spaceId },
      user.id,
      Permission.VIEWER,
    );

    const blob = await readBlob(context.var.platform, spaceId, blobId);
    if (!blob) return notFoundResponse("Blob");

    return new Response(new Uint8Array(blob.bytes), {
      headers: {
        ...servedFileSecurityHeaders(blob.extension, blob.name),
        "Content-Type": blob.extension ? blob.mimeType : "application/octet-stream",
        "Content-Length": String(blob.bytes.byteLength),
        "Cache-Control": "private, max-age=86400, immutable",
      },
    });
  }, "Failed to read job blob");
