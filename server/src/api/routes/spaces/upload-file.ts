import {
  authenticateDocumentAccess,
  authenticateJobTokenOrSpaceRole,
  authenticateSpaceAccess,
  requireSpace,
} from "#acl/guards.ts";
import { Permission, ResourceType } from "#acl/permissions.ts";
import { matchesWeak } from "#api/conditional.ts";
import { requireParam, withApiErrorHandling } from "#api/http.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";
import { corePlatform, invoke } from "#core/client.ts";
import { isSafeUploadPath } from "#core/native/addon.ts";
import type { FileIndexEntry } from "#core/types.ts";
import { isActiveSpace } from "#db/auth/spaceIndex.ts";
import {
  isMediaExtension,
  mimeTypeForExtension,
  webMimeTypeForPath,
} from "#files/fileTypes.ts";
import { isModelPreviewRequest, serveModelPreview } from "#files/modelPreview.ts";
import { appLogger } from "#observability/logger.ts";
import type { Platform } from "#platform/platform.ts";
import { EXTENSION_ASSET_CSP, servedFileSecurityHeaders } from "#utils/csp.ts";

async function getFileIndexEntry(
  platform: Platform,
  spaceId: string,
  path: string,
): Promise<FileIndexEntry | null> {
  if (!(await isActiveSpace(platform, spaceId))) return null;

  return invoke(spaceId, "files.get", { path });
}

function withMediaCors(response: Response): Response {
  response.headers.set("Access-Control-Allow-Origin", "*");
  return response;
}

async function serveTransformed(
  spaceId: string,
  path: string,
  searchParams: URLSearchParams,
): Promise<Response | null> {
  if (searchParams.size === 0) return null;
  const platform = await corePlatform();
  const served = await platform.serveTransformed(spaceId, path, searchParams.toString());
  if (!served) return null;
  switch (served.outcome) {
    case "invalidPath":
      return new Response("Invalid path", { status: 400 });
    case "notFound":
      return new Response("File not found", { status: 404 });
    case "failed":
      return new Response("Image could not be transformed", { status: 502 });
  }
  const { body, contentType, extension, cacheControl } = served;
  if (!body || !contentType || !extension || !cacheControl) {
    throw new Error("The core served a transform without its file");
  }
  return new Response(new Uint8Array(body), {
    status: 200,
    headers: {
      "Content-Type": contentType,
      "Content-Length": String(body.byteLength),
      "Cache-Control": cacheControl,
      ...servedFileSecurityHeaders(extension),
    },
  });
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

      const extension = path.split(".").pop()?.toLowerCase();
      if (!extension) {
        return new Response("Missing file extension", { status: 400 });
      }
      const mimeType = mimeTypeForExtension(extension);
      const storage = context.var.platform.blobStore;

      const indexed = await getFileIndexEntry(context.var.platform, spaceId, path);
      if (isMediaExtension(extension)) {
        await requireSpace(context.var.platform, spaceId);
      } else {
        const documentId = indexed?.documentId ?? null;
        if (documentId) {
          await authenticateDocumentAccess(
            context.var.platform,
            context.var.credentials,
            spaceId,
            documentId,
            Permission.VIEWER,
            { shareLinks: true },
          );
        } else {
          await authenticateSpaceAccess(
            context.var.platform,
            context.var.credentials,
            spaceId,
            Permission.VIEWER,
          );
        }
      }

      const searchParams = new URL(context.req.url).searchParams;
      if (isModelPreviewRequest(searchParams, extension)) {
        return serveModelPreview(context.var.platform, spaceId, path, extension, storage);
      }

      const transformed = await serveTransformed(spaceId, path, searchParams);
      if (transformed) return transformed;

      // Served from here rather than redirected, so the sandbox policy always applies.
      const asPage =
        searchParams.get("preview") === "1" && webMimeTypeForPath(path) === "text/html";

      const redirect = asPage ? null : await storage.redirectUrl?.(spaceId, path);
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

      const info = await storage.stat(spaceId, path);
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

        const stream = await storage.readStream(spaceId, path, { start, end });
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

      const stream = await storage.readStream(spaceId, path);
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

      const documentId =
        (await getFileIndexEntry(context.var.platform, spaceId, path))?.documentId ??
        null;
      await authenticateJobTokenOrSpaceRole(
        context.var.platform,
        context.var.credentials,
        spaceId,
        Permission.EDITOR,
        documentId ? { type: ResourceType.DOCUMENT, id: documentId } : undefined,
      );

      await invoke({ platform: context.var.platform, spaceId }, "files.delete", { path });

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
