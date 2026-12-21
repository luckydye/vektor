import {
  authenticateJobTokenOrSpaceRole,
  authenticateSpaceAccess,
  spaceAccessToViewer,
} from "#acl/guards.ts";
import { type AclViewer, Permission, ResourceType } from "#acl/permissions.ts";
import { filterReadableResources } from "#acl/store.ts";
import {
  badRequestResponse,
  errorResponse,
  jsonResponse,
  requireParam,
  withApiErrorHandling,
} from "#api/http.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";
import { coreSpace, invoke } from "#core/client.ts";
import { parseCoreError } from "#core/errors.ts";
import { withBodySource } from "#core/streams.ts";
import type { StoredUpload } from "#files/storage.ts";
import { appLogger } from "#observability/logger.ts";
import type { Platform } from "#platform/platform.ts";
import { updateDocumentEmbedding } from "#search/indexing.ts";

async function filterAccessibleFiles<T extends { documentId: string | null }>(
  platform: Platform,
  spaceId: string,
  files: T[],
  viewer: AclViewer | null,
): Promise<T[]> {
  if (!viewer) return files;

  const parentIds = [
    ...new Set(
      files
        .map((file) => file.documentId)
        .filter((documentId): documentId is string => documentId !== null),
    ),
  ];
  const readableParentIds = await filterReadableResources(
    platform,
    spaceId,
    ResourceType.DOCUMENT,
    parentIds,
    viewer,
  );

  return files.filter((file) =>
    file.documentId === null
      ? !viewer.documentScope
      : readableParentIds.has(file.documentId),
  );
}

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
      const space = await coreSpace(store);
      const stored = await withBodySource(body, (source) =>
        space.storeUpload(
          originalName,
          documentId,
          context.req.raw.headers.get("content-type"),
          source,
        ),
      );
      const { key, url } = JSON.parse(stored) as StoredUpload;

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
