import {
  authenticateJobTokenOrSpaceRole,
  authenticateSpaceAccess,
  spaceAccessToViewer,
} from "#acl/guards.ts";
import { Permission, ResourceType } from "#acl/permissions.ts";
import {
  badRequestResponse,
  errorResponse,
  jsonResponse,
  requireParam,
  withApiErrorHandling,
} from "#api/http.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";

import {
  filterAccessibleFiles,
  getFileIndexEntries,
  upsertFileIndexEntry,
} from "#core/files.ts";
import { extractFileText } from "#files/extractText.ts";
import {
  readImageDimensions,
  readStoredImageDimensions,
} from "#files/imageDimensions.ts";
import { isSafeUploadIdPart } from "#files/uploads.ts";
import { appLogger } from "#observability/logger.ts";
import type { Platform } from "#platform/platform.ts";
import { updateDocumentEmbedding } from "#search/indexing.ts";

const MAX_TEXT_EXTRACTION_SIZE = 25 * 1024 * 1024;

function safeExtension(originalName: string): string {
  const candidate = originalName.split(".").pop()?.toLowerCase() ?? "";
  return /^[a-z0-9]{1,16}$/.test(candidate) ? candidate : "bin";
}

export const GET: ApiRouteHandler = (context) =>
  withApiErrorHandling(
    async () => {
      const spaceId = requireParam(context.var.params, "spaceId");
      const access = await authenticateSpaceAccess(
        context.var.platform,
        context.var.credentials,
        spaceId,
        Permission.VIEWER,
        {
          allowResourceGrants: true,
        },
      );

      const storage = context.var.platform.blobStore;
      const query = new URL(context.req.raw.url).searchParams;
      const limitParam = query.get("limit");
      const limit = limitParam === null ? undefined : Number(limitParam);
      if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
        return badRequestResponse("Invalid limit");
      }
      const listing = await storage.list(spaceId, {
        limit,
        cursor: query.get("cursor") ?? undefined,
      });
      const files = listing.files;

      const index = await getFileIndexEntries(
        context.var.platform,
        spaceId,
        files.map((f) => f.key),
      );
      const visible = await filterAccessibleFiles(
        context.var.platform,
        spaceId,
        files.map((f) => {
          const entry = index.get(f.key);
          return {
            ...f,
            documentId: entry?.documentId ?? null,
            originalName: entry?.originalName ?? null,
            mimeType: entry?.mimeType ?? null,
          };
        }),
        spaceAccessToViewer(access),
      );

      return jsonResponse(
        {
          files: visible.map((f) => ({
            ...f,
            url: storage.url(spaceId, f.key),
          })),
          ...(listing.cursor ? { cursor: listing.cursor } : {}),
        },
        200,
      );
    },
    {
      fallbackMessage: "Failed to list uploads",
      onError: (error) => {
        appLogger.error("List uploads error", { error });
        return errorResponse("Failed to list uploads", 500);
      },
    },
  );

export const POST: ApiRouteHandler = (context) =>
  withApiErrorHandling(
    async () => {
      const spaceId = requireParam(context.var.params, "spaceId");

      await authenticateSpaceAccess(
        context.var.platform,
        context.var.credentials,
        spaceId,
        Permission.EDITOR,
        {
          allowResourceGrants: true,
        },
      );

      const query = new URL(context.req.raw.url).searchParams;
      const originalName = query.get("filename") ?? "upload";
      const documentId = query.get("documentId");
      const body = context.req.raw.body;

      if (!body) {
        return badRequestResponse("No file provided");
      }

      if (documentId !== null && !isSafeUploadIdPart(documentId)) {
        return badRequestResponse("Invalid documentId");
      }

      await authenticateJobTokenOrSpaceRole(
        context.var.platform,
        context.var.credentials,
        spaceId,
        Permission.EDITOR,
        documentId ? { type: ResourceType.DOCUMENT, id: documentId } : undefined,
      );

      const contentType = context.req.raw.headers.get("content-type") ?? undefined;
      const storage = context.var.platform.blobStore;
      const { key, url, size } = await storage.putHashed(
        spaceId,
        safeExtension(originalName),
        body,
        contentType,
      );

      const stored =
        size > MAX_TEXT_EXTRACTION_SIZE ? null : await storage.read(spaceId, key);
      const extractedText = stored
        ? await extractFileText(
            context.var.platform.pdf,
            stored,
            originalName,
            contentType,
          )
        : null;

      const dimensions = stored
        ? readImageDimensions(stored)
        : await readStoredImageDimensions(storage, spaceId, key);

      const store = { platform: context.var.platform, spaceId };
      await upsertFileIndexEntry(store, {
        path: key,
        documentId: documentId ?? null,
        originalName,
        mimeType: contentType ?? null,
        size,
        width: dimensions?.width ?? null,
        height: dimensions?.height ?? null,
        url,
        extractedText,
      });

      if (documentId) {
        updateDocumentEmbedding(store, documentId).catch((err) => {
          appLogger.warn("Failed to re-index document after upload", { error: err });
        });
      }

      return jsonResponse({ url, key }, 200);
    },
    {
      fallbackMessage: "Failed to upload file",
      onError: (error) => {
        appLogger.error("Upload file error", { error });
        return errorResponse("Failed to upload file", 500);
      },
    },
  );
