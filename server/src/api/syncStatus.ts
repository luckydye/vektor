/**
 * Whether a document's edits have reached the server's storage. Editors and
 * outbox drains report pending edits; the realtime client reports the
 * connection and edits the server refused.
 */

export type ConnectionState = "online" | "offline" | "signed-out" | "forbidden";

export type DocumentSyncStatus =
  | { state: "saved" }
  | { state: "saving" }
  | { state: "offline"; reason: "offline" | "signed-out" }
  | { state: "rejected"; message: string };

const pending = new Map<string, Set<object>>();
const rejected = new Map<string, string>();
const connections = new Map<string, ConnectionState>();
const listeners = new Set<() => void>();

function key(spaceId: string, documentId: string): string {
  return `${spaceId}:${documentId}`;
}

function notify(): void {
  for (const listener of [...listeners]) listener();
}

export function setPendingEdits(
  source: object,
  spaceId: string,
  documentId: string,
  isPending: boolean,
): void {
  const id = key(spaceId, documentId);
  const sources = pending.get(id) ?? new Set();
  if (isPending === sources.has(source)) return;
  if (isPending) sources.add(source);
  else sources.delete(source);
  if (sources.size > 0) pending.set(id, sources);
  else {
    pending.delete(id);
    rejected.delete(id);
  }
  notify();
}

export function setRejectedEdits(
  spaceId: string,
  documentId: string,
  message: string,
): void {
  rejected.set(key(spaceId, documentId), message);
  notify();
}

export function setConnectionState(spaceId: string, state: ConnectionState): void {
  if (connections.get(spaceId) === state) return;
  connections.set(spaceId, state);
  notify();
}

export function documentSyncStatus(
  spaceId: string,
  documentId: string,
): DocumentSyncStatus {
  const id = key(spaceId, documentId);
  if (!pending.has(id)) return { state: "saved" };
  const refusal = rejected.get(id);
  if (refusal) return { state: "rejected", message: refusal };
  const connection = connections.get(spaceId) ?? "offline";
  if (connection === "forbidden") {
    return { state: "rejected", message: "You no longer have access to this space" };
  }
  if (connection === "online") return { state: "saving" };
  return { state: "offline", reason: connection };
}

export function subscribeSyncStatus(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
