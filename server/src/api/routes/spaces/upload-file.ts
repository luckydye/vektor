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
import { invoke } from "#core/client.ts";

import { getFileIndexEntry } from "#db/space/files.ts";
import { isMediaExtension, mimeTypeForExtension } from "#files/fileTypes.ts";
import {
  isModelPreviewRequest,
  parseTransformParams,
  queueTransformPurge,
  serveModelPreview,
  serveTransformed,
} from "#files/transforms.ts";
import { isSafeUploadPath } from "#files/uploads.ts";
import { appLogger } from "#observability/logger.ts";
import type { Platform } from "#platform/platform.ts";
import { servedFileSecurityHeaders } from "#utils/csp.ts";

function withMediaCors(response: Response): Response {
  response.headers.set("Access-Control-Allow-Origin", "*");
  return response;
}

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

      const transformParams = parseTransformParams(searchParams, extension);
      if (transformParams) {
        return serveTransformed(
          context.var.platform,
          spaceId,
          path,
          transformParams,
          storage,
        );
      }

      const redirect = await storage.redirectUrl?.(spaceId, path);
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
        "Content-Type": mimeType,
        "Cache-Control": "private, max-age=3600",
        "Accept-Ranges": "bytes",
        ETag: info.etag,
        ...servedFileSecurityHeaders(extension, indexed?.originalName),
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

      await context.var.platform.blobStore.delete(spaceId, path);
      await invoke({ platform: context.var.platform, spaceId }, "files.delete", {
        path,
      });
      queueTransformPurge(context.var.platform, spaceId, path);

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
