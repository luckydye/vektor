import {
  badRequestResponse,
  createdResponse,
  forbiddenResponse,
  parseJsonBody,
  requireParam,
  withApiErrorHandling,
} from "#api/http.ts";
import { registryErrorResponse } from "#api/routes/marketplace/errors.ts";
import { authorizeExtensionInstall } from "#api/routes/spaces/extensionAuth.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";
import { downloadRegistryPackage } from "#extensions/registry.ts";
import { serializeExtension } from "#extensions/serialize.ts";
import {
  createExtension,
  getExtension,
  getExtensionSourcePolicy,
  updateExtension,
} from "#extensions/store.ts";
import { appLogger } from "#observability/logger.ts";

interface InstallBody {
  extensionId?: unknown;
  version?: unknown;
}

/**
 * Install an extension from the store
 *
 * POST /api/v1/spaces/:spaceId/extensions/install
 * Install (or update to) a version of a store extension.
 * The caller names an extension, never a URL: the server resolves the version
 * through the registry's own documents, downloads it, and verifies the
 * published checksum before the package is unzipped. The result is stored with
 * `source: "marketplace"` so the space can tell later where its code came from
 * — and so an operator who allows only `marketplace` can prove nothing was
 * side-loaded.
 *
 * @tag Extensions
 * @body
 */
export const POST: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const spaceId = requireParam(context.var.params, "spaceId");

    const installedBy = await authorizeExtensionInstall(context, spaceId);

    if (!getExtensionSourcePolicy().includes("marketplace")) {
      return forbiddenResponse(
        "This server does not allow installing extensions from a store.",
      );
    }

    const body = await parseJsonBody<InstallBody>(context.req.raw);
    const extensionId = body.extensionId;
    if (typeof extensionId !== "string" || !extensionId.trim()) {
      return badRequestResponse("extensionId is required");
    }
    if (body.version !== undefined && typeof body.version !== "string") {
      return badRequestResponse("version must be a string");
    }

    let resolved: Awaited<ReturnType<typeof downloadRegistryPackage>>;
    try {
      resolved = await downloadRegistryPackage(
        context.var.platform.fetch,
        extensionId.trim(),
        body.version,
      );
    } catch (error) {
      return registryErrorResponse(error);
    }

    const { detail, version, buffer } = resolved;

    const existing = await getExtension(context.var.platform, spaceId, detail.id, {
      includeDisabled: true,
    });

    const source = {
      source: "marketplace" as const,
      sourceRef: `${detail.id}@${version.version}`,
      sourcePublisher: detail.publisher,
    };

    let ext: Awaited<ReturnType<typeof createExtension>> | null;
    try {
      ext = existing
        ? await updateExtension(context.var.platform, spaceId, detail.id, buffer, source)
        : await createExtension(
            context.var.platform,
            spaceId,
            detail.id,
            buffer,
            installedBy,
            source,
          );
    } catch (error) {
      const message = error instanceof Error ? error.message : "Invalid package";
      appLogger.warn("Store extension failed validation", {
        extensionId: detail.id,
        version: version.version,
        error,
      });
      return badRequestResponse(`Invalid extension package: ${message}`);
    }

    if (!ext) {
      return badRequestResponse("Failed to save extension");
    }

    appLogger.info("Installed extension from the store", {
      spaceId,
      extensionId: ext.id,
      version: ext.manifest.version,
      publisher: detail.publisher,
      userId: installedBy,
    });

    return createdResponse(serializeExtension(ext));
  }, "Failed to install extension");
