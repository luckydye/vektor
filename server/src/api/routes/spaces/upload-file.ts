import type { Database } from "@vektorapp/identity";
import { requireSpace } from "#acl/guards.ts";
import { matchesWeak } from "#api/conditional.ts";
import { requireParam, withApiErrorHandling } from "#api/http.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";
import { invoke } from "#core/client.ts";
import { isSafeUploadPath } from "#core/native/addon.ts";
import type { FileIndexEntry } from "#core/types.ts";
import { isActiveSpace } from "#db/spaceIndex.ts";
import { blobs } from "#files/blobs.ts";
import {
  isMediaExtension,
  mimeTypeForExtension,
  webMimeTypeForPath,
} from "#files/fileTypes.ts";
import { serveTransformed } from "#files/imageTransform.ts";
import { isModelPreviewRequest, serveModelPreview } from "#files/modelPreview.ts";
import {
  authorizeReferenceDelete,
  authorizeReferenceRead,
  isChatReference,
} from "#files/reference.ts";
import { appLogger } from "#observability/logger.ts";
import { EXTENSION_ASSET_CSP, servedFileSecurityHeaders } from "#utils/csp.ts";

async function getFileIndexEntry(
  authDb: Database,
  spaceId: string,
  path: string,
): Promise<FileIndexEntry | null> {
  if (!(await isActiveSpace(authDb, spaceId))) return null;

  return invoke(spaceId, "files.get", { path });
}

function withMediaCors(response: Response): Response {
  response.headers.set("Access-Control-Allow-Origin", "*");
  return response;
}

const UPLOAD_KEY_PATTERN = /^[0-9a-f]{2}\/[a-zA-Z0-9._-]+\.[a-zA-Z0-9]{1,16}$/;
const WORKFLOW_RESULT_PATTERN = /^artifacts\/workflow\/([a-zA-Z0-9_-]+)\/result\.json$/;

function isUploadBlobKey(path: string): boolean {
  return isSafeUploadPath(path) && UPLOAD_KEY_PATTERN.test(path);
}

/**
 * Download an uploaded file
 *
 * @tag Files
 * @jobToken
 * @param path Storage path of the file.
 * @media any
 */
export const GET: ApiRouteHandler = (context) =>
  withApiErrorHandling(
    async () => {
      const spaceId = requireParam(context.var.params, "spaceId");
      const path = requireParam(context.var.params, "path");

      if (!isSafeUploadPath(path)) {
        return new Response("Invalid path", { status: 400 });
      }

      const filename = path.split("/").pop() ?? "";
      const dot = filename.lastIndexOf(".");
      const extension = dot > 0 ? filename.slice(dot + 1).toLowerCase() : "";
      if (!extension) {
        return new Response("Missing file extension", { status: 400 });
      }
      const mimeType = mimeTypeForExtension(extension);

      const indexed = await getFileIndexEntry(context.var.services.authDb, spaceId, path);
      const workflowResultMatch = !indexed ? WORKFLOW_RESULT_PATTERN.exec(path) : null;
      if (!indexed && !isUploadBlobKey(path) && !workflowResultMatch) {
        return new Response("File not found", { status: 404 });
      }
      let referenceId = indexed?.referenceId ?? null;
      if (workflowResultMatch) {
        const run = await invoke(spaceId, "runs.get", { runId: workflowResultMatch[1] });
        if (!run) {
          return new Response("File not found", { status: 404 });
        }
        referenceId = run.documentId;
      }
      if (isMediaExtension(extension) && !(referenceId && isChatReference(referenceId))) {
        await requireSpace(context.var.services.authDb, spaceId);
      } else {
        await authorizeReferenceRead(
          context.var.services,
          context.var.credentials,
          spaceId,
          referenceId,
          { shareLinks: true },
        );
      }

      const searchParams = new URL(context.req.url).searchParams;
      if (isModelPreviewRequest(searchParams, extension)) {
        return serveModelPreview(spaceId, path, extension);
      }

      const transformed = await serveTransformed(
        context.var.services.imageTransformer,
        spaceId,
        path,
        extension,
        searchParams,
      );
      if (transformed) return transformed;

      // Served from here rather than redirected, so the sandbox policy always applies.
      const asPage =
        searchParams.get("preview") === "1" && webMimeTypeForPath(path) === "text/html";

      const redirect = asPage ? null : await blobs.redirectUrl(spaceId, path);
      if (redirect) {
        return new Response(null, {
          status: 302,
          headers: {
            Location: redirect,
            "Cache-Control": "private, max-age=3600",
            "Access-Control-Allow-Origin": "*",
          },
        });
      }

      const info = await blobs.stat(spaceId, path);
      if (!info) {
        return new Response("File not found", { status: 404 });
      }
      const fileSize = info.size;

      const ifNoneMatch = context.req.raw.headers.get("if-none-match");
      if (ifNoneMatch && matchesWeak(ifNoneMatch, info.etag)) {
        return new Response(null, {
          status: 304,
          headers: {
            ETag: info.etag,
            "Cache-Control": "private, max-age=3600",
            "Access-Control-Allow-Origin": "*",
          },
        });
      }

      const baseHeaders: Record<string, string> = {
        "Content-Type": asPage ? "text/html" : mimeType,
        "Cache-Control": "private, max-age=3600",
        "Accept-Ranges": "bytes",
        ETag: info.etag,
        ...servedFileSecurityHeaders(extension, indexed?.originalName),
        ...(asPage
          ? {
              "Content-Disposition": "inline",
              "Content-Security-Policy": EXTENSION_ASSET_CSP,
            }
          : {}),
      };

      const rangeHeader = context.req.raw.headers.get("range");
      if (rangeHeader) {
        const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
        const start = match?.[1]
          ? Number(match[1])
          : match?.[2]
            ? Math.max(0, fileSize - Number(match[2]))
            : Number.NaN;
        const end =
          match?.[1] && match[2]
            ? Math.min(Number(match[2]), fileSize - 1)
            : fileSize - 1;

        if (!match || Number.isNaN(start) || start >= fileSize || start > end) {
          return new Response("Range not satisfiable", {
            status: 416,
            headers: {
              "Content-Range": `bytes */${fileSize}`,
              "Cache-Control": "private, max-age=3600",
              "Access-Control-Allow-Origin": "*",
            },
          });
        }

        const stream = await blobs.readStream(spaceId, path, { start, end });
        if (!stream) {
          return new Response("File not found", { status: 404 });
        }
        return new Response(stream, {
          status: 206,
          headers: {
            ...baseHeaders,
            "Content-Range": `bytes ${start}-${end}/${fileSize}`,
            "Content-Length": String(end - start + 1),
          },
        });
      }

      const stream = await blobs.readStream(spaceId, path);
      if (!stream) {
        return new Response("File not found", { status: 404 });
      }
      return new Response(stream, {
        status: 200,
        headers: {
          ...baseHeaders,
          "Content-Length": String(fileSize),
        },
      });
    },
    {
      fallbackMessage: "Failed to serve file",
      onError: (error) => {
        appLogger.error("File serve error", { error });
        return new Response("Failed to serve file", { status: 500 });
      },
    },
  ).then(withMediaCors);

/**
 * Delete an uploaded file
 *
 * @tag Files
 * @jobToken
 * @param path Storage path of the file.
 */
export const DELETE: ApiRouteHandler = (context) =>
  withApiErrorHandling(
    async () => {
      const spaceId = requireParam(context.var.params, "spaceId");
      const path = requireParam(context.var.params, "path");

      if (!isSafeUploadPath(path)) {
        return new Response("Invalid path", { status: 400 });
      }

      const indexed = await getFileIndexEntry(context.var.services.authDb, spaceId, path);
      if (!indexed && !isUploadBlobKey(path)) {
        return new Response("File not found", { status: 404 });
      }
      const referenceId = indexed?.referenceId ?? null;
      await authorizeReferenceDelete(
        context.var.services,
        context.var.credentials,
        spaceId,
        referenceId,
      );

      await invoke(spaceId, "files.delete", { path });

      return new Response(null, { status: 204 });
    },
    {
      fallbackMessage: "Failed to delete file",
      onError: (error) => {
        appLogger.error("File delete error", { error });
        return new Response("Failed to delete file", { status: 500 });
      },
    },
  );
