import { type RealtimeEventInput, realtimeTopics } from "#realtime/protocol.ts";

export type SpaceChange =
  | {
      kind: "category";
      action: "created" | "updated" | "deleted" | "reordered";
      data: Record<string, unknown>;
    }
  | {
      kind: "documentProperties";
      documentId: string;
      affectsTree: boolean;
      data: Record<string, unknown>;
    }
  | { kind: "extensions" }
  | { kind: "audit"; event: string; documentId: string }
  | {
      kind: "gitRefs";
      documentId: string;
      refs: { name: string; from: string | null; to: string | null }[];
    };

function categoryTopics(
  action: "created" | "updated" | "deleted" | "reordered",
  fields: Record<string, unknown>,
): RealtimeEventInput[] {
  const data = {
    kind: action === "reordered" ? "categories_reordered" : `category_${action}`,
    ...fields,
  };
  return [
    { topic: realtimeTopics.categories, data },
    { topic: realtimeTopics.documentTree, data },
  ];
}

export const documentLockChangedKind = "document_lock_changed";

export const gitRefsUpdatedKind = "git_refs_updated";

function documentEventKind(event: string): string {
  switch (event) {
    case "create":
      return "document_created";
    case "save":
      return "document_saved";
    case "publish":
      return "document_published";
    case "unpublish":
      return "document_unpublished";
    case "restore":
      return "document_restored";
    case "archive":
      return "document_archived";
    case "delete":
      return "document_deleted";
    case "acl_grant":
      return "document_acl_granted";
    case "acl_revoke":
      return "document_acl_revoked";
    default:
      return `document_${event}`;
  }
}

function auditTopics(event: string, docId: string): RealtimeEventInput[] {
  const data = { kind: documentEventKind(event), documentId: docId };
  switch (event) {
    case "lock":
    case "unlock": {
      const lock = { kind: documentLockChangedKind, documentId: docId, event };
      return [
        { topic: realtimeTopics.documents, data: lock },
        { topic: realtimeTopics.document(docId), data: lock },
      ];
    }
    case "save":
      return [
        { topic: realtimeTopics.documents, data },
        { topic: realtimeTopics.document(docId), data },
      ];
    case "acl_grant":
    case "acl_revoke":
      return [{ topic: realtimeTopics.acl, data }];
    case "publish":
    case "unpublish":
    case "restore":
    case "archive":
    case "delete":
    case "create":
      return [
        { topic: realtimeTopics.documents, data },
        { topic: realtimeTopics.documentTree, data },
        { topic: realtimeTopics.document(docId), data },
      ];
    default:
      return [];
  }
}

export function changeToEvents(change: SpaceChange): RealtimeEventInput[] {
  switch (change.kind) {
    case "category":
      return categoryTopics(change.action, change.data);
    case "extensions":
      return [{ topic: realtimeTopics.extensions, data: { kind: "extensions_changed" } }];
    case "audit":
      return auditTopics(change.event, change.documentId);
    case "gitRefs":
      return [
        {
          topic: realtimeTopics.document(change.documentId),
          data: { kind: gitRefsUpdatedKind, refs: change.refs },
        },
      ];
    case "documentProperties":
      return [
        { topic: realtimeTopics.properties, data: change.data },
        { topic: realtimeTopics.document(change.documentId), data: change.data },
        ...(change.affectsTree
          ? [
              { topic: realtimeTopics.documentTree, data: change.data },
              { topic: realtimeTopics.categoryDocuments, data: change.data },
            ]
          : []),
      ];
  }
}
