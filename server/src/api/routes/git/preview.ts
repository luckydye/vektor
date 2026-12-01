/**
 * A repository commit served as a website, for the live preview beside a bot
 * that is building one. Access is the signed token in the path — see
 * `#git/preview.ts` for why it cannot be the session.
 */

import { notFoundResponse, requireParam, withApiErrorHandling } from "#api/http.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";
import { webMimeTypeForPath } from "#files/fileTypes.ts";
import { isSafePath, raw } from "#git/plumbing.ts";
import { verifyPreviewToken } from "#git/preview.ts";
import { EXTENSION_ASSET_CSP } from "#utils/csp.ts";

/** Types a browser runs as a document of their own, which the sandbox must cover. */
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
          // Pinned to a commit, so the bytes behind this URL never change.
          "Cache-Control": "private, max-age=31536000, immutable",
          "X-Content-Type-Options": "nosniff",
          // Scripts and stylesheets carry no CSP: Chrome hangs module imports
          // that have one. They only run inside the sandboxed document.
          ...(DOCUMENT_TYPES.has(type)
            ? { "Content-Security-Policy": EXTENSION_ASSET_CSP }
            : {}),
        },
      },
    );
  });
