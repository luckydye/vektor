import type { Attribution } from "#acl/apps.ts";
import { currentAttribution } from "#acl/attribution.ts";
import { invoke } from "#core/client.ts";
import type { SpaceStore } from "#db/client/store.ts";
import type { AuditLog } from "#db/schema/space.ts";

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

export interface AuditDetails {
  ip?: string;
  userAgent?: string;
  referrer?: string;
  message?: string;
  previousValue?: string;
  newValue?: string;
  permission?: string;
  propertyKey?: string;
  propertyType?: string;
  commentId?: string;
  parentId?: string | null;
  reference?: string | null;
  targetUserId?: string;
  targetGroupId?: string;
  targetName?: string;
  resourceType?: string;
  resourceId?: string;
  parentRev?: number | null;
}

interface CreateAuditLogParams {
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

export async function listDocumentContributorIds(
  s: SpaceStore,
  documentId: string,
): Promise<string[]> {
  return invoke<string[]>(s, "audit.contributorIds", { documentId });
}
