import {
  authenticateJobTokenOrSpaceRole,
  authenticateSpaceAccess,
  spaceAccessToViewer,
} from "#acl/guards.ts";
import { Permission } from "#acl/permissions.ts";
import { authorizeTriggerWrites } from "#acl/propertyTriggers.ts";
import { readableDocumentIds } from "#acl/store.ts";
import { documentEtag, preconditionFailed } from "#api/conditional.ts";
import {
  badRequestResponse,
  forbiddenResponse,
  jsonResponse,
  parseJsonBody,
  parsePaginationParams,
  requireParam,
  withApiErrorHandling,
} from "#api/http.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";
import { invoke } from "#core/client.ts";
import type { PropertyInit } from "#core/types.ts";
import {
  getDocumentTypeForContentType,
  getMimeType,
  prepareDocumentContent,
} from "#documents/content.ts";
import {
  InvalidDocumentPropertyPatchError,
  propertyValueToText,
  ReservedDocumentPropertyKeyError,
  TRIGGER_PROPERTY_TYPE,
} from "#documents/properties.ts";
import { isSerializedDocumentType, repositoryDocumentType } from "#documents/types.ts";
import { getSpace } from "#spaces/spaces.ts";
import { normalizeTimestamp } from "#utils/datetime.ts";
import {
  isRepositoryCreationEnabled,
  isWorkflowCreationEnabled,
  WORKFLOWS_DISABLED_MESSAGE,
} from "#utils/spacePreferences.ts";

function propertyInitToSlugText(value: PropertyInit | undefined): string | undefined {
  if (value === undefined) return undefined;

  if (Array.isArray(value)) {
    return propertyValueToText(value.map((item) => String(item)));
  }

  if (typeof value === "object" && value !== null && "value" in value) {
    return propertyInitToSlugText(value.value as PropertyInit | undefined);
  }

  if (value === null) return undefined;
  return String(value);
}

function parseDocumentTimestamp(value: unknown, field: string): Date | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.trim() === "") {
    throw badRequestResponse(`${field} must be a valid date string`);
  }

  try {
    return normalizeTimestamp(value);
  } catch {
    throw badRequestResponse(`${field} must be a valid date string`);
  }
}

/**
 * List the documents of a space
 *
 * @tag Documents
 * @jobToken
 * @paginated
 * @query type Only documents of this document type.
 * @query excludeType Leave out documents of this document type.
 * @query categorySlugs Comma-separated category slugs to list documents from.
 * @query grouped:boolean With `categorySlugs`, group the result by category.
 * @query parentId List the children of this document instead of the space.
 * @query sort With `parentId`, order the children by this property key; empty values come last.
 * @query order With `sort`, `asc` (default) or `desc`.
 * @query includeFiles:boolean Append the space's uploaded files as `file` entries.
 * @query archived:boolean List the archived (soft-deleted) documents instead. Takes `editor`.
 * @query pinned:boolean List only the pinned documents instead.
 * @response #/components/schemas/DocumentPage
 */
export const GET: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const spaceId = requireParam(context.var.params, "spaceId");
    const archived = new URL(context.req.url).searchParams.get("archived") === "true";
    const pinned = new URL(context.req.url).searchParams.get("pinned") === "true";

    const access = await authenticateSpaceAccess(
      context.var.services,
      context.var.credentials,
      spaceId,
      archived ? Permission.EDITOR : Permission.VIEWER,
      {
        allowResourceGrants: !archived,
      },
    );
    const viewer = spaceAccessToViewer(access);

    const { limit, cursor } = parsePaginationParams(
      new URL(context.req.url).searchParams,
      { defaultLimit: 50, maxLimit: 500 },
    );
    const typeParam =
      new URL(context.req.url).searchParams.get("type")?.trim() || undefined;
    const excludeTypeParam =
      new URL(context.req.url).searchParams.get("excludeType")?.trim() || undefined;
    const categorySlugsParam = new URL(context.req.url).searchParams.get("categorySlugs");
    const grouped = new URL(context.req.url).searchParams.get("grouped") === "true";
    const includeFiles =
      new URL(context.req.url).searchParams.get("includeFiles") === "true";
    const parentIdParam =
      new URL(context.req.url).searchParams.get("parentId")?.trim() || undefined;
    const sortParam =
      new URL(context.req.url).searchParams.get("sort")?.trim() || undefined;
    const orderParam = new URL(context.req.url).searchParams.get("order") ?? "asc";
    if (sortParam && !parentIdParam) {
      return badRequestResponse("sort is only supported with parentId");
    }
    if (orderParam !== "asc" && orderParam !== "desc") {
      return badRequestResponse("order must be asc or desc");
    }

    const categorySlugs = categorySlugsParam
      ? categorySlugsParam
          .split(",")
          .map((slug) => slug.trim())
          .filter(Boolean)
      : [];

    const readable = await readableDocumentIds(
      context.var.services,
      spaceId,
      viewer,
      archived ? Permission.EDITOR : Permission.VIEWER,
    );

    if (archived) {
      const { documents, nextCursor } = await invoke(spaceId, "documents.listArchived", {
        readable,
        limit,
        cursor,
        parentId: parentIdParam,
      });
      return jsonResponse({ documents, limit, nextCursor });
    }

    if (pinned) {
      const documents = await invoke(spaceId, "documents.listPinned", { readable });
      return jsonResponse({ documents, total: documents.length, nextCursor: null });
    }

    if (categorySlugs.length > 0) {
      const documentsByCategory = await invoke(spaceId, "documents.allByCategories", {
        categorySlugs,
        readable,
        userEmail: access.user?.email,
      });
      const filteredDocumentsByCategory = new Map(
        documentsByCategory.map(([slug, docs]) => [
          slug,
          docs.filter((doc) => !typeParam || doc.type === typeParam),
        ]),
      );

      if (grouped) {
        return jsonResponse({
          documentsByCategory: Object.fromEntries(filteredDocumentsByCategory),
          categorySlugs,
        });
      }

      const seen = new Set<string>();
      const documents = [];

      for (const slug of categorySlugs) {
        const bucket = filteredDocumentsByCategory.get(slug) ?? [];
        for (const doc of bucket) {
          if (seen.has(doc.id)) continue;
          seen.add(doc.id);
          documents.push(doc);
        }
      }

      return jsonResponse({ documents, total: documents.length, nextCursor: null });
    }

    if (parentIdParam) {
      const { documents, total, nextCursor } = await invoke(
        spaceId,
        "documents.children",
        {
          readable,
          parentId: parentIdParam,
          limit,
          cursor,
          sort: sortParam,
          descending: orderParam === "desc",
        },
      );
      return jsonResponse({ documents, total, limit, nextCursor });
    }

    const actor = access.aclUserId ? { userId: access.aclUserId } : undefined;
    const { documents, total, nextCursor } = await invoke(
      spaceId,
      "documents.list",
      {
        readable,
        countTotal: viewer !== null,
        limit,
        documentType: typeParam,
        excludeType: excludeTypeParam,
        cursor,
        includeFiles,
      },
      actor,
    );
    return jsonResponse({ documents, total, limit, nextCursor });
  }, "Failed to list documents");

/**
 * Create a document
 *
 * `If-None-Match: *` with `identityKey` naming one of the supplied properties
 * creates only while no document in the space carries that key and value; a
 * collision answers 412 with the document that does.
 *
 * @tag Documents
 * @jobToken
 * @body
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
      throw forbiddenResponse("Job token is missing user context");
    }

    const contentType = getMimeType(context.req.raw.headers.get("Content-Type"));
    let content: string;
    let properties: Record<string, PropertyInit> | undefined;
    let identityKeyField: unknown;
    let parentId: string | undefined;
    let type: string | undefined;
    let slugHint: string | undefined;
    let createdAt: Date | undefined;
    let updatedAt: Date | undefined;
    let readonly = false;

    if (contentType === "application/json") {
      const body = (await parseJsonBody(context.req.raw)) as Record<string, unknown>;
      const jsonContent = body.content;
      const jsonProperties = body.properties;
      const jsonParentId = body.parentId;
      const jsonType = body.type;
      const jsonSlug = body.slug;
      const jsonCreatedAt = body.createdAt;
      const jsonUpdatedAt = body.updatedAt;
      const jsonReadonly = body.readonly;
      const jsonBodyContentType =
        typeof body.contentType === "string" ? body.contentType : undefined;
      identityKeyField = body.identityKey;

      if (typeof jsonContent !== "string") {
        throw badRequestResponse("Content is required and must be a string");
      }

      content = jsonContent;
      properties =
        typeof jsonProperties === "object" &&
        jsonProperties !== null &&
        !Array.isArray(jsonProperties)
          ? (jsonProperties as Record<string, PropertyInit>)
          : undefined;
      parentId = typeof jsonParentId === "string" ? jsonParentId : undefined;
      type = typeof jsonType === "string" ? jsonType : undefined;
      if (jsonReadonly !== undefined && typeof jsonReadonly !== "boolean") {
        throw badRequestResponse("Readonly must be a boolean");
      }
      readonly = jsonReadonly ?? false;
      if (jsonSlug && typeof jsonSlug === "string") slugHint = jsonSlug;
      createdAt = parseDocumentTimestamp(jsonCreatedAt, "createdAt");
      updatedAt = parseDocumentTimestamp(jsonUpdatedAt, "updatedAt");
      if ((createdAt || updatedAt) && auth.type !== "job") {
        throw badRequestResponse(
          "Custom document timestamps require access-token or job-token authentication",
        );
      }
      if (!isSerializedDocumentType(type)) {
        content = prepareDocumentContent(content, jsonBodyContentType ?? null);
      }
    } else {
      const rawContent = await context.req.raw.text();
      const inferredType = getDocumentTypeForContentType(contentType);
      type = context.req.raw.headers.get("X-Document-Type") ?? inferredType;
      content = isSerializedDocumentType(type)
        ? rawContent
        : prepareDocumentContent(rawContent, contentType);
      const titleHeader = context.req.raw.headers.get("X-Document-Title");
      const slugHeader = context.req.raw.headers.get("X-Document-Slug");
      if (slugHeader) slugHint = slugHeader;
      if (titleHeader || slugHeader)
        properties = {
          ...(titleHeader ? { title: titleHeader } : {}),
          ...(slugHeader ? { slug: slugHeader } : {}),
        };
    }

    if (type === "workflow" || type === repositoryDocumentType) {
      const space = await getSpace(context.var.services, spaceId);
      if (type === "workflow" && !isWorkflowCreationEnabled(space?.preferences)) {
        throw forbiddenResponse(WORKFLOWS_DISABLED_MESSAGE);
      }
      if (
        type === repositoryDocumentType &&
        !isRepositoryCreationEnabled(space?.preferences)
      ) {
        throw forbiddenResponse("Repository creation is disabled for this space");
      }
    }

    const titleValue = properties?.title;
    const slugBase = slugHint || propertyInitToSlugText(titleValue) || "untitled";

    const identityKey =
      context.req.raw.headers.get("if-none-match")?.trim() === "*"
        ? requireIdentityKey(identityKeyField, properties)
        : null;

    const triggers = Object.entries(properties ?? {}).filter(
      ([, init]) =>
        typeof init === "object" &&
        init !== null &&
        !Array.isArray(init) &&
        init.type === TRIGGER_PROPERTY_TYPE,
    );
    try {
      await authorizeTriggerWrites(
        context.var.services,
        spaceId,
        null,
        Object.fromEntries(triggers),
        userId,
      );
    } catch (error) {
      if (
        error instanceof InvalidDocumentPropertyPatchError ||
        error instanceof ReservedDocumentPropertyKeyError
      ) {
        throw badRequestResponse(error.message);
      }
      throw error;
    }

    const input = {
      slug: slugBase,
      content,
      properties,
      parentId,
      type,
      readonly,
      createdAt,
      updatedAt,
    };
    let createdId: string;
    if (identityKey) {
      const outcome = await invoke(
        spaceId,
        "documents.createUnique",
        { ...input, uniqueKey: identityKey },
        { userId },
      );
      if (!outcome.ok) {
        return preconditionFailed(outcome.holder, documentEtag(outcome.holder.changeSeq));
      }
      createdId = outcome.document.id;
    } else {
      createdId = (await invoke(spaceId, "documents.create", input, { userId })).id;
    }

    const created = await invoke(spaceId, "documents.get", { id: createdId });
    if (!created) throw new Error("Created document is missing");
    const createdContent = await invoke(spaceId, "documents.content", { id: createdId });

    return jsonResponse(
      {
        document:
          createdContent === null ? created : { ...created, content: createdContent },
      },
      201,
      {
        ETag: documentEtag(created.changeSeq),
      },
    );
  }, "Failed to create document");

function requireIdentityKey(
  key: unknown,
  properties: Record<string, PropertyInit> | undefined,
): string {
  if (typeof key !== "string" || !key.trim()) {
    throw badRequestResponse("identityKey is required with If-None-Match");
  }
  if (properties?.[key] === undefined) {
    throw badRequestResponse(`identityKey "${key}" names no supplied property`);
  }
  return key;
}
