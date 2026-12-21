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
import { invoke } from "#core/client.ts";
import { parseCoreError } from "#core/errors.ts";
import { filterAccessibleFiles, storeUpload } from "#core/files.ts";
import { appLogger } from "#observability/logger.ts";
import { updateDocumentEmbedding } from "#search/indexing.ts";

/**
 * List the files uploaded to a space
 *
 * @tag Files
 * @jobToken
 */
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

      const index = await invoke(
        { platform: context.var.platform, spaceId },
        "files.getMany",
        {
          paths: files.map((f) => f.key),
        },
      );
      const visible = await filterAccessibleFiles(
        context.var.platform,
        spaceId,
        files.map((f) => {
          const entry = index[f.key];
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

/**
 * Upload a file
 *
 * @tag Files
 * @jobToken
 * @body binary
 * @status 201
 */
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

      await authenticateJobTokenOrSpaceRole(
        context.var.platform,
        context.var.credentials,
        spaceId,
        Permission.EDITOR,
        documentId ? { type: ResourceType.DOCUMENT, id: documentId } : undefined,
      );

      const store = { platform: context.var.platform, spaceId };
      const { key, url } = await storeUpload(
        store,
        {
          originalName,
          documentId: documentId ?? undefined,
          mimeType: context.req.raw.headers.get("content-type") ?? undefined,
        },
        body,
      );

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
        const { kind, message } = parseCoreError(error);
        if (kind === "invalid") return badRequestResponse(message);
        appLogger.error("Upload file error", { error });
        return errorResponse("Failed to upload file", 500);
      },
    },
  );
