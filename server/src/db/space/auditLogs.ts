import type { Attribution } from "#acl/apps.ts";
import { currentAttribution } from "#acl/attribution.ts";
import { invoke } from "#core/client.ts";
import type { SpaceStore } from "#db/client/store.ts";
import { decodeSeekCursor, encodeSeekCursor } from "#db/cursor.ts";
import type { AuditLog } from "#db/schema/space.ts";

/**
 * Every event kind the audit log records.
 *
 * `save` is an edit to the current revision.
 */
export type AuditEvent =
  | "view"
  | "comment"
  | "save"
  | "publish"
  | "unpublish"
  | "restore"
  | "archive"
  | "delete"
  | "acl_grant"
  | "acl_revoke"
  | "create"
  | "lock"
  | "unlock"
  | "property_update"
  | "property_delete";

export const DOCUMENT_CONTRIBUTION_AUDIT_EVENTS: AuditEvent[] = [
  "create",
  "save",
  "restore",
  "publish",
];

/**
 * Optional details attached to an audit log entry. Which fields are populated
 * depends on the event; all of them are absent unless the event sets them.
 */
export interface AuditDetails {
  ip?: string;
  userAgent?: string;
  referrer?: string;
  message?: string;
  /** Value before the change; absent when the property or grant is new. */
  previousValue?: string;
  /** Value after the change; absent on deletes. */
  newValue?: string;
  permission?: string;
  propertyKey?: string;
  propertyType?: string;
  /** Comment created by a comment event. */
  commentId?: string;
  /** Parent comment when the comment is a direct reply. */
  parentId?: string | null;
  /** Document selector or position anchoring the comment thread. */
  reference?: string | null;
  /** ACL events: user the permission change applies to. */
  targetUserId?: string;
  /** ACL events: group the permission change applies to. */
  targetGroupId?: string;
  /** ACL events: name (or email/id) of the target when the change was made. */
  targetName?: string;
  /** ACL events: resource type the permission applies to. */
  resourceType?: string;
  /** ACL events: resource the permission applies to (feature name for features). */
  resourceId?: string;
  /** Revision number this save was based on. */
  parentRev?: number | null;
}

export interface CreateAuditLogParams {
  spaceId?: string;
  docId: string;
  revisionId?: number;
  userId?: string;
  event: AuditEvent;
  details?: AuditDetails;
}

type CoreAuditLog = Omit<AuditLog, "createdAt"> & { createdAt: number };

function toAuditLog(row: CoreAuditLog): AuditLog {
  return { ...row, createdAt: new Date(row.createdAt * 1000) };
}

type CoreAuditLogPage = { logs: CoreAuditLog[]; nextCursor: string | null };

/** Record an audit entry, credited to the current request's app, and tell the realtime layer it happened. */
export async function createAuditLog(
  s: SpaceStore,
  params: CreateAuditLogParams,
): Promise<AuditLog> {
  const attribution = currentAttribution();
  const created = await invoke<CoreAuditLog>(
    s,
    "audit.create",
    {
      silent: params.spaceId === undefined,
      docId: params.docId,
      revisionId: params.revisionId,
      event: params.event,
      detailsJson: params.details ? JSON.stringify(params.details) : undefined,
    },
    {
      userId: params.userId,
      attribution: attribution ?? undefined,
    },
  );
  return toAuditLog(created);
}

// Cursor encodes the (createdAt, id) position of the last returned row.
export function encodeAuditCursor(createdAt: Date, id: number): string {
  return encodeSeekCursor(createdAt.getTime(), id);
}

export function decodeAuditCursor(
  cursor: string,
): { createdAt: Date; id: number } | null {
  const pos = decodeSeekCursor(cursor, "number");
  if (!pos) return null;
  return { createdAt: new Date(pos.t), id: pos.id as number };
}

export async function getAuditLogsForDocument(
  s: SpaceStore,
  docId: string,
  limit = 50,
  cursor?: string,
): Promise<{ rows: AuditLog[]; nextCursor: string | null }> {
  const page = await invoke<CoreAuditLogPage>(s, "audit.document", {
    documentId: docId,
    limit,
    cursor,
  });
  return { rows: page.logs.map(toAuditLog), nextCursor: page.nextCursor };
}

export async function getRecentAuditLogs(
  s: SpaceStore,
  limit = 50,
  cursor?: string,
): Promise<{ rows: AuditLog[]; nextCursor: string | null }> {
  const page = await invoke<CoreAuditLogPage>(s, "audit.list", {
    limit,
    cursor,
  });
  return { rows: page.logs.map(toAuditLog), nextCursor: page.nextCursor };
}

export function parseAuditDetails(log: AuditLog): AuditDetails | null {
  if (!log.details) return null;
  try {
    return JSON.parse(log.details);
  } catch {
    return null;
  }
}

export function parseAuditAttribution(log: AuditLog): Attribution | null {
  return log.attribution ? (JSON.parse(log.attribution) as Attribution) : null;
}

/**
 * Everyone who has contributed content to a document: its author, plus every
 * account behind a contribution audit event on it, or that an app acted for.
 */
export async function listDocumentContributorIds(
  s: SpaceStore,
  documentId: string,
): Promise<string[]> {
  return invoke<string[]>(s, "audit.contributorIds", { documentId });
}
