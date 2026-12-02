/**
 * What a write changed, and who needs to hear about it.
 *
 * Repositories describe the change in their own vocabulary and know nothing
 * about topics; this module owns the mapping from a change to the topics it
 * publishes on. `SpaceChange` is a type, so a repository importing it keeps no
 * runtime dependency on the realtime layer.
 */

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
  | { kind: "audit"; event: string; documentId: string };

/**
 * Both topics carry the same payload: the tree renders categories too.
 *
 * `kind` is part of the wire format — clients switch on it — so it is rebuilt
 * here rather than left implicit in the change's discriminator.
 */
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

/** A repository document's branches moved: a push or a server-side commit published. */
export const gitRefsUpdatedKind = "git_refs_updated";

/**
 * What a document audit event announces, as the payload's `kind`: the past
 * tense of the change, like `document_created`.
 */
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

/**
 * Which audit events reach clients. An event not listed here is recorded in the
 * audit log without any websocket traffic — the empty list is the decision, not
 * an oversight.
 *
 * Document events carry the document they concern, so a realtime trigger can
 * name it: `kind` says what happened and `documentId` what it happened to.
 * Without that a listener only learns that something in the space changed.
 */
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
