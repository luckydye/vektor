import {
  notFoundResponse,
  requireParam,
  requireUser,
  withApiErrorHandling,
} from "#api/http.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";
import { getUserAvatar } from "#db/userAvatars.ts";
import { servedFileSecurityHeaders } from "#utils/csp.ts";

const EXTENSION_BY_CONTENT_TYPE: Record<string, string> = {
  "image/webp": "webp",
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/avif": "avif",
};

/**
 * Read a user's uploaded profile image
 *
 * @tag Users
 * @param userId User id.
 */
export const GET: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    requireUser(context);
    const userId = requireParam(context.var.params, "userId");

    const avatar = await getUserAvatar(context.var.services.authDb, userId);
    if (!avatar) {
      throw notFoundResponse("Avatar");
    }

    const etag = `"${avatar.hash}"`;
    const version = new URL(context.req.url).searchParams.get("v");
    const cacheControl =
      version === avatar.hash
        ? "private, max-age=31536000, immutable"
        : "private, no-cache";
    const extension = EXTENSION_BY_CONTENT_TYPE[avatar.contentType] ?? "webp";

    if (context.req.header("if-none-match") === etag) {
      return new Response(null, {
        status: 304,
        headers: {
          ETag: etag,
          "Cache-Control": cacheControl,
        },
      });
    }

    return new Response(new Uint8Array(avatar.bytes), {
      status: 200,
      headers: {
        "Content-Type": avatar.contentType,
        "Content-Length": String(avatar.bytes.byteLength),
        ETag: etag,
        "Cache-Control": cacheControl,
        ...servedFileSecurityHeaders(extension),
      },
    });
  }, "Failed to load profile image");
