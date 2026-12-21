import { notFoundResponse, requireParam, withApiErrorHandling } from "#api/http.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";
import { corePlatform } from "#core/client.ts";
import { parseCoreError } from "#core/errors.ts";
import { bodyToStream } from "#core/streams.ts";
import { webMimeTypeForPath } from "#files/fileTypes.ts";
import { verifyPreviewToken } from "#git/preview.ts";
import { EXTENSION_ASSET_CSP } from "#utils/csp.ts";

const DOCUMENT_TYPES = new Set(["text/html", "image/svg+xml"]);

/**
 * A file of a previewed repository commit
 *
 * @tag Git
 * @param token Signed preview token naming the repository and commit.
 * @param path File path inside the commit; a directory serves its `index.html`.
 * @media any
 */
export const GET: ApiRouteHandler = (context) =>
  withApiErrorHandling(
    async () => {
      const grant = verifyPreviewToken(requireParam(context.var.params, "token"));
      if (!grant) throw notFoundResponse("Preview");

      const requested = context.var.params.path ?? "";
      const path =
        requested === "" || requested.endsWith("/")
          ? `${requested}index.html`
          : requested;

      const core = await corePlatform();
      const content = await core.gitRaw(
        grant.spaceId,
        grant.documentId,
        grant.commit,
        path,
      );
      if (!content) throw notFoundResponse("File");

      const type = webMimeTypeForPath(path);
      return new Response(bodyToStream(content), {
        headers: {
          "Content-Type": type,
          "Content-Length": String(content.size),
          "Cache-Control": "private, max-age=31536000, immutable",
          "X-Content-Type-Options": "nosniff",
          ...(DOCUMENT_TYPES.has(type)
            ? { "Content-Security-Policy": EXTENSION_ASSET_CSP }
            : {}),
        },
      });
    },
    {
      onError: (error) =>
        parseCoreError(error).kind === "invalid" ? notFoundResponse("File") : undefined,
    },
  );
