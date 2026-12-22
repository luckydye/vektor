import { authenticateJobTokenOrSpaceRole } from "#acl/guards.ts";
import { Permission } from "#acl/permissions.ts";
import {
  badRequestResponse,
  createdResponse,
  forbiddenResponse,
  jsonResponse,
  parseFormBody,
  requireParam,
  withApiErrorHandling,
} from "#api/http.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";
import { invoke } from "#core/client.ts";
import { readAppBundle } from "#extensions/app/bundle.ts";
import { lintApp } from "#extensions/app/lint.ts";
import { extractManifest } from "#extensions/manifest.ts";
import { MAX_PACKAGE_ARCHIVE_BYTES } from "#extensions/packageCache.ts";
import { serializeExtensionDraft } from "#extensions/serialize.ts";
import { getExtensionSourcePolicy } from "#extensions/store.ts";

/**
 * List the app drafts waiting for review
 *
 * GET /api/v1/spaces/:spaceId/extension-drafts
 *
 * @tag Extensions
 * @jobToken
 */
export const GET: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const spaceId = requireParam(context.var.params, "spaceId");
    await authenticateJobTokenOrSpaceRole(
      context.var.services,
      context.var.credentials,
      spaceId,
      Permission.EDITOR,
    );
    const drafts = await invoke(spaceId, "extensions.drafts");
    return jsonResponse({ drafts: drafts.map(serializeExtensionDraft) });
  }, "Failed to list extension drafts");

/**
 * Save an app draft
 *
 * POST /api/v1/spaces/:spaceId/extension-drafts
 * Stores a zipped app for review, replacing its earlier draft. Any editor may save one, because
 * nothing runs until somebody who manages extensions applies it. Only sandboxed apps
 * (`entries.app`) can be drafts: other extensions run in the page of whoever previews them.
 * A mistake in its code or its use of the UI kit refuses the draft, with the lines to fix.
 *
 * @tag Extensions
 * @jobToken
 * @body binary
 * @status 201
 */
export const POST: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const spaceId = requireParam(context.var.params, "spaceId");
    const auth = await authenticateJobTokenOrSpaceRole(
      context.var.services,
      context.var.credentials,
      spaceId,
      Permission.EDITOR,
    );
    const userId = auth.type === "user" ? auth.user.id : auth.userId;
    if (!userId) {
      return forbiddenResponse("Anonymous job tokens are not allowed to save drafts");
    }
    if (!getExtensionSourcePolicy().includes("upload")) {
      return forbiddenResponse("This server does not allow uploading extension packages");
    }

    const file = (await parseFormBody(context.req.raw)).get("file");
    if (!(file instanceof File)) return badRequestResponse("No file provided");
    if (file.size > MAX_PACKAGE_ARCHIVE_BYTES) {
      return badRequestResponse(
        `Extension package exceeds maximum size of ${MAX_PACKAGE_ARCHIVE_BYTES / 1024 / 1024}MB`,
      );
    }

    const buffer = Buffer.from(await file.arrayBuffer());
    let manifest: ReturnType<typeof extractManifest>;
    try {
      manifest = extractManifest(buffer);
    } catch (error) {
      return badRequestResponse(
        `Invalid extension package: ${error instanceof Error ? error.message : error}`,
      );
    }
    const bundle = readAppBundle(buffer);
    if (!bundle) {
      return badRequestResponse(
        "Only sandboxed apps (entries.app) can be saved as drafts",
      );
    }
    const problems = await lintApp(bundle, context.var.services.moduleParser);
    if (problems.length > 0) {
      return badRequestResponse(
        `The draft was not saved. Fix this first:\n${problems.join("\n")}`,
      );
    }

    const draft = await invoke(
      spaceId,
      "extensions.saveDraft",
      { id: manifest.id, package: buffer.toString("base64") },
      { userId },
    );
    return createdResponse(serializeExtensionDraft(draft));
  }, "Failed to save extension draft");
