import { resolveGranteeName } from "#acl/directory.ts";
import { authenticateJobTokenOrSpaceRole } from "#acl/guards.ts";
import { channelOfBotPrincipal, Permission, ResourceType } from "#acl/permissions.ts";
import {
  badRequestResponse,
  errorResponse,
  forbiddenResponse,
  jsonResponse,
  notFoundResponse,
  parseJsonBody,
  requireParam,
  withApiErrorHandling,
} from "#api/http.ts";
import type { ApiContext, ApiRouteHandler } from "#api/server/types.ts";
import type { SpaceStore } from "#db/client/store.ts";
import { getChatSession } from "#core/chatSessions.ts";
import { getDocument } from "#core/documents.ts";
import { parseCoreError } from "#core/errors.ts";
import {
  type CommitFile,
  commitFiles,
  repositoryBlob,
  repositoryFile,
  repositoryLog,
  repositoryOverview,
  repositoryTree,
  resolveCommit,
} from "#core/git.ts";
import { optionalPropertyValueToText } from "#documents/properties.ts";
import { documentIsReadonly, repositoryDocumentType } from "#documents/types.ts";
import { mimeTypeForExtension } from "#files/fileTypes.ts";
import { createPreviewToken } from "#git/preview.ts";
import { servedFileSecurityHeaders } from "#utils/csp.ts";

const MAX_LOG = 100;

async function authorizeRepository(context: ApiContext, role: Permission) {
  const spaceId = requireParam(context.var.params, "spaceId");
  const documentId = requireParam(context.var.params, "documentId");
  const auth = await authenticateJobTokenOrSpaceRole(
    context.var.platform,
    context.var.credentials,
    spaceId,
    role,
    { type: ResourceType.DOCUMENT, id: documentId },
  );
  const store = { platform: context.var.platform, spaceId };
  const document = await getDocument(store, documentId);
  if (!document || document.type !== repositoryDocumentType) {
    throw notFoundResponse("Repository");
  }
  return { auth, store, spaceId, documentId, document };
}

async function commitAuthor(
  store: SpaceStore,
  auth: Awaited<ReturnType<typeof authorizeRepository>>["auth"],
): Promise<{ name: string; email: string }> {
  if (auth.type === "user") {
    return { name: auth.user.name || auth.user.email, email: auth.user.email };
  }
  const email = "noreply@vektor";
  if (!auth.userId) return { name: "Vektor", email };
  const channelId = channelOfBotPrincipal(auth.userId);
  if (channelId) {
    const channel = await getChatSession(store, channelId);
    return { name: channel?.title ?? "Bot", email };
  }
  return {
    name: (await resolveGranteeName(store.platform, auth.userId)) ?? auth.userId,
    email,
  };
}

function parseCommitFiles(value: unknown): CommitFile[] {
  if (!Array.isArray(value)) throw badRequestResponse("files must be an array");
  return value.map((entry): CommitFile => {
    const file = entry as {
      path?: unknown;
      content?: unknown;
      base64?: unknown;
      delete?: unknown;
    };
    if (typeof file.path !== "string")
      throw badRequestResponse("Every file needs a path");
    if (file.delete === true) return { path: file.path };
    if (typeof file.content === "string") {
      return { path: file.path, content: Buffer.from(file.content, "utf8") };
    }
    if (typeof file.base64 === "string") {
      return { path: file.path, content: Buffer.from(file.base64, "base64") };
    }
    throw badRequestResponse(`${file.path} needs content, base64 or delete`);
  });
}

function repositoryErrorResponse(error: unknown): Response | undefined {
  const { kind, message } = parseCoreError(error);
  if (kind === "conflict") return errorResponse(message, 409);
  if (kind === "invalid") return badRequestResponse(message);
  return undefined;
}

/**
 * Commit files to a repository document
 *
 * Writes one commit from the files in the body and publishes it exactly as a
 * push would, for callers with no git of their own.
 *
 * @tag Git
 * @jobToken
 * @body
 */
export const POST: ApiRouteHandler = (context) =>
  withApiErrorHandling(
    async () => {
      const { auth, store, spaceId, document } = await authorizeRepository(
        context,
        Permission.EDITOR,
      );
      if (document.archived || documentIsReadonly(document)) {
        throw forbiddenResponse("Repository is archived or read-only");
      }

      const body = await parseJsonBody<{
        branch?: unknown;
        parent?: unknown;
        message?: unknown;
        replace?: unknown;
        files?: unknown;
      }>(context.req.raw);
      if (typeof body.message !== "string")
        throw badRequestResponse("message is required");
      if (body.branch !== undefined && typeof body.branch !== "string") {
        throw badRequestResponse("branch must be a string");
      }
      if (body.parent !== undefined && typeof body.parent !== "string") {
        throw badRequestResponse("parent must be a string");
      }

      const result = await commitFiles(
        spaceId,
        document.id,
        {
          branch: body.branch ?? "main",
          parent: body.parent,
          message: body.message,
          author: await commitAuthor(store, auth),
          replace: body.replace === true,
        },
        parseCommitFiles(body.files),
      );
      return jsonResponse({
        ...result,
        document: {
          id: document.id,
          slug: document.slug,
          title: optionalPropertyValueToText(document.properties?.title),
        },
      });
    },
    {
      fallbackMessage: "Failed to commit",
      onError: repositoryErrorResponse,
    },
  );

/**
 * Repository state for a repository document
 *
 * @tag Git
 * @jobToken
 */
export const GET: ApiRouteHandler = (context) =>
  withApiErrorHandling(
    async () => {
      const { spaceId, documentId } = await authorizeRepository(
        context,
        Permission.VIEWER,
      );

      const query = new URL(context.req.url).searchParams;
      const rev = query.get("rev") ?? "main";
      const path = query.get("path") ?? "";

      switch (query.get("view") ?? "overview") {
        case "overview":
          return jsonResponse(await repositoryOverview(spaceId, documentId));
        case "tree": {
          const entries = await repositoryTree(spaceId, documentId, rev, path);
          if (!entries) throw notFoundResponse("Tree");
          return jsonResponse({ entries });
        }
        case "blob": {
          if (path === "") throw badRequestResponse("A blob needs a path");
          const file = await repositoryBlob(spaceId, documentId, rev, path);
          if (!file) throw notFoundResponse("File");
          return jsonResponse(file);
        }
        case "raw": {
          if (path === "") throw badRequestResponse("A file needs a path");
          const content = await repositoryFile(spaceId, documentId, rev, path);
          if (!content) throw notFoundResponse("File");

          const name = path.split("/").pop() ?? "";
          const extension = name.includes(".") ? name.split(".").pop() : undefined;
          return new Response(content.body, {
            headers: {
              "Content-Type": mimeTypeForExtension(extension),
              "Content-Length": String(content.size),
              "Cache-Control": "private, max-age=300",
              ...servedFileSecurityHeaders(extension, name),
            },
          });
        }
        case "preview": {
          const commit = await resolveCommit(spaceId, documentId, rev);
          if (!commit) throw notFoundResponse("Revision");
          return jsonResponse({
            commit,
            url: `/api/v1/repository/${createPreviewToken({ spaceId, documentId, commit })}/`,
          });
        }
        case "log": {
          const requested = Number(query.get("limit") ?? "30");
          const limit = Number.isInteger(requested)
            ? Math.min(Math.max(requested, 1), MAX_LOG)
            : 30;
          return jsonResponse({
            commits: await repositoryLog(spaceId, documentId, rev, limit),
          });
        }
        default:
          throw badRequestResponse("Unknown view");
      }
    },
    { onError: repositoryErrorResponse },
  );
