import { verifyAccess } from "#acl/guards.ts";
import { Permission, ResourceType } from "#acl/permissions.ts";
import {
  notFoundResponse,
  requireParam,
  requireUser,
  withApiErrorHandling,
} from "#api/http.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";

import { extractFile } from "#extensions/manifest.ts";
import {
  cacheExtensionArchive,
  getCachedExtensionArchive,
} from "#extensions/packageCache.ts";
import { getExtension, getExtensionPackage } from "#extensions/store.ts";
import { webMimeTypeForPath } from "#files/fileTypes.ts";
import { appLogger } from "#observability/logger.ts";
import { EXTENSION_ASSET_CSP, EXTENSION_ASSET_CSP_SCRIPT } from "#utils/csp.ts";

/**
 * Serve a file from the extension package
 *
 * GET /api/v1/spaces/:spaceId/extensions/:extensionId/assets/*
 * Serve assets from extension zip package.
 * Assets are extracted on-demand from the stored zip.
 * Access is granted if user is an editor on the space OR has explicit ACL entry for the extension.
 *
 * @tag Extensions
 * @param path Path of the asset inside the extension package.
 * @media any
 */
export const GET: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const user = requireUser(context);
    const spaceId = requireParam(context.var.params, "spaceId");
    const extensionId = requireParam(context.var.params, "extensionId");
    const assetPath = context.var.params.path;

    if (!assetPath) {
      return notFoundResponse("Asset path");
    }

    await verifyAccess(
      context.var.platform,
      spaceId,
      { type: ResourceType.EXTENSION, id: extensionId },
      user.id,
      Permission.VIEWER,
    );

    const extension = await getExtension(context.var.platform, spaceId, extensionId);
    if (!extension) {
      return notFoundResponse("Extension");
    }

    const archiveKey = `${spaceId}:${extensionId}:${extension.updatedAt.getTime()}`;
    let packageBuffer = getCachedExtensionArchive(archiveKey);
    if (!packageBuffer) {
      const stored = await getExtensionPackage(
        context.var.platform,
        spaceId,
        extensionId,
      );
      if (!stored) {
        return notFoundResponse("Extension");
      }
      cacheExtensionArchive(archiveKey, stored);
      packageBuffer = stored;
    }

    let fileData: Buffer | null = null;
    try {
      fileData = extractFile(packageBuffer, assetPath);
    } catch (err) {
      appLogger.warn(
        `Failed to extract extension asset '${assetPath}' for '${extensionId}'`,
        { error: err },
      );
      return notFoundResponse("Asset");
    }
    if (!fileData) {
      return notFoundResponse("Asset");
    }

    const mimeType = webMimeTypeForPath(assetPath);
    const ext = assetPath.split(".").pop()?.toLowerCase() ?? "";
    const isScript = ext === "js" || ext === "mjs" || ext === "css";
    const csp = isScript ? EXTENSION_ASSET_CSP_SCRIPT : EXTENSION_ASSET_CSP;
    const versioned = new URL(context.req.url).searchParams.has("v");

    const headers: Record<string, string> = {
      "Content-Type": mimeType,
      "Content-Length": String(fileData.length),
      "Cache-Control": versioned
        ? "private, max-age=31536000, immutable"
        : "private, max-age=3600",
      "X-Content-Type-Options": "nosniff",
    };
    if (csp !== null) {
      headers["Content-Security-Policy"] = csp;
    }

    return new Response(fileData as unknown as BodyInit, { status: 200, headers });
  }, "Failed to serve asset");
