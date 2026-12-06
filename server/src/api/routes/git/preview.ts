import { notFoundResponse, requireParam, withApiErrorHandling } from "#api/http.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";
import { webMimeTypeForPath } from "#files/fileTypes.ts";
import { isSafePath, raw } from "#git/plumbing.ts";
import { verifyPreviewToken } from "#git/preview.ts";
import { EXTENSION_ASSET_CSP } from "#utils/csp.ts";

const DOCUMENT_TYPES = new Set(["text/html", "image/svg+xml"]);

export const GET: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const grant = verifyPreviewToken(requireParam(context.var.params, "token"));
    if (!grant) throw notFoundResponse("Preview");

    const requested = context.var.params.path ?? "";
    const path =
      requested === "" || requested.endsWith("/") ? `${requested}index.html` : requested;
    if (!isSafePath(path)) throw notFoundResponse("File");

    const content = await raw(
      context.var.platform.blobStore,
      grant.spaceId,
      grant.documentId,
      "main",
      grant.commit,
      path,
    );
    if (!content) throw notFoundResponse("File");

    const type = webMimeTypeForPath(path);
    return new Response(
      content.body instanceof ReadableStream
        ? content.body
        : new Uint8Array(content.body),
      {
        headers: {
          "Content-Type": type,
          "Content-Length": String(content.size),
          "Cache-Control": "private, max-age=31536000, immutable",
          "X-Content-Type-Options": "nosniff",
          ...(DOCUMENT_TYPES.has(type)
            ? { "Content-Security-Policy": EXTENSION_ASSET_CSP }
            : {}),
        },
      },
    );
  });
