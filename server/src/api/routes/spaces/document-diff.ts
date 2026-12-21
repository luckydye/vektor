import { createPatch } from "diff";
import { authenticateDocumentAccess, verifyRevisionAccess } from "#acl/guards.ts";
import { Permission } from "#acl/permissions.ts";
import {
  badRequestResponse,
  notFoundResponse,
  parseQueryInt,
  requireParam,
  withApiErrorHandling,
} from "#api/http.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";
import { invoke } from "#core/client.ts";

import { isSerializedDocumentType } from "#documents/types.ts";
import type { Platform } from "#platform/platform.ts";
import { escapeHtml, prettyPrintHtml } from "#utils/html.ts";
import { inlineHtmlDiff } from "#utils/inlineHtmlDiff.ts";

async function getRevision(platform: Platform, rev: number, spaceId: string, id: string) {
  const metadata = await invoke({ platform, spaceId }, "revisions.getMetadata", {
    documentId: id,
    rev,
  });
  if (!metadata) {
    throw notFoundResponse("Revision");
  }

  const content = await invoke({ platform, spaceId }, "revisions.getContent", {
    documentId: id,
    rev,
  });
  if (content === null) {
    throw notFoundResponse("Revision");
  }

  return content;
}

/**
 * Diff a revision against its parent
 *
 * Returns a patch between two revisions: `rev` against `base`, defaulting to
 * the published revision. The resolved base comes back in
 * `X-Diff-Base-Rev` so a caller that took the default can name both sides of
 * the comparison — the viewer puts them in its URL.
 *
 * @tag Documents
 * @query rev! Revision number to diff.
 */
export const GET: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const spaceId = requireParam(context.var.params, "spaceId");
    const id = requireParam(context.var.params, "documentId");
    const searchParams = new URL(context.req.url).searchParams;
    const revParam = searchParams.get("rev");
    if (!revParam) {
      throw badRequestResponse("Revision query parameter is required");
    }
    const rev = parseQueryInt(searchParams, "rev", { min: 1 });
    const baseParam = searchParams.get("base");
    const requestedBaseRev =
      baseParam === null || baseParam.trim() === ""
        ? null
        : parseQueryInt(searchParams, "base", { min: 1 });

    const { aclUserId } = await authenticateDocumentAccess(
      context.var.platform,
      context.var.credentials,
      spaceId,
      id,
      Permission.VIEWER,
    );

    await verifyRevisionAccess(context.var.platform, spaceId, id, aclUserId, [rev]);

    const revisionContent = await getRevision(context.var.platform, rev, spaceId, id);
    const store = { platform: context.var.platform, spaceId };
    const document = await invoke(store, "documents.get", { id });
    if (!document) {
      throw notFoundResponse("Document");
    }
    const compareBaseRev = requestedBaseRev ?? document.publishedRev;
    if (!compareBaseRev) {
      throw badRequestResponse("Document has no comparable base revision");
    }
    await verifyRevisionAccess(context.var.platform, spaceId, id, aclUserId, [
      compareBaseRev,
    ]);

    const baseContent = await invoke(store, "revisions.getContent", {
      documentId: id,
      rev: compareBaseRev,
    });
    if (baseContent === null) {
      throw requestedBaseRev === null
        ? badRequestResponse("Document has no comparable base content")
        : notFoundResponse("Base revision");
    }

    const serialized = isSerializedDocumentType(document.type);
    const sourcePatch = createPatch(id, baseContent, revisionContent);

    if (searchParams.get("format") === "html") {
      const html = serialized
        ? `<pre>${escapeHtml(sourcePatch)}</pre>`
        : inlineHtmlDiff(baseContent, revisionContent);
      return new Response(html, {
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Content-Length": Buffer.byteLength(html).toString(),
          "X-Diff-Base-Rev": String(compareBaseRev),
        },
      });
    }

    return new Response(
      serialized
        ? sourcePatch
        : createPatch(id, prettyPrintHtml(baseContent), prettyPrintHtml(revisionContent)),
      { headers: { "X-Diff-Base-Rev": String(compareBaseRev) } },
    );
  }, "Failed to compute revision diff");
