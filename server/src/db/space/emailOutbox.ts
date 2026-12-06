import { invoke } from "#core/client.ts";
import type { SpaceStore } from "#db/client/store.ts";
import type { emailNotificationOutbox } from "#db/schema/space.ts";

export type { EmailNotificationOutbox } from "#db/schema/space.ts";

export type EmailNotificationKind =
  | "document_published"
  | "document_mention"
  | "comment_created"
  | "comment_mention"
  | "job_notification";

export interface EmailNotificationInit {
  kind: EmailNotificationKind;
  sourceId: string;
  documentId: string;
  publishedRevision?: number | null;
  previousPublishedRevision?: number | null;
  actorId: string;
}

type EmailNotificationRow = typeof emailNotificationOutbox.$inferSelect;

type CoreEmailNotificationRow = Omit<
  EmailNotificationRow,
  "availableAt" | "createdAt" | "updatedAt" | "sentAt"
> & {
  availableAt: number;
  createdAt: number;
  updatedAt: number;
  sentAt: number | null;
};

function toEmailNotificationRow(row: CoreEmailNotificationRow): EmailNotificationRow {
  return {
    ...row,
    availableAt: new Date(row.availableAt * 1000),
    createdAt: new Date(row.createdAt * 1000),
    updatedAt: new Date(row.updatedAt * 1000),
    sentAt: row.sentAt === null ? null : new Date(row.sentAt * 1000),
  };
}

/**
 * Queue one outbox row per recipient. Returns how many rows were actually
 * written — a recipient already queued for the same source is dropped by the
 * conflict clause rather than notified twice.
 */
export async function insertEmailNotifications(
  s: SpaceStore,
  notification: EmailNotificationInit,
  recipientUserIds: string[],
): Promise<number> {
  if (recipientUserIds.length === 0) return 0;
  return invoke<number>(s, "email.insertNotifications", {
    notification,
    recipientUserIds,
  });
}

/** When the next row becomes claimable, or null when none will. */
export async function nextEmailNotificationAt(s: SpaceStore): Promise<Date | null> {
  const at = await invoke<number | null>(s, "email.nextAt");
  return at === null ? null : new Date(at * 1000);
}

export async function claimDueEmailNotifications(
  s: SpaceStore,
  limit = 50,
): Promise<(typeof emailNotificationOutbox.$inferSelect)[]> {
  const rows = await invoke<CoreEmailNotificationRow[]>(s, "email.claimDue", {
    limit,
  });
  return rows.map(toEmailNotificationRow);
}

export async function markEmailNotificationSent(
  s: SpaceStore,
  id: string,
): Promise<void> {
  await invoke(s, "email.markSent", { id });
}

export async function markEmailNotificationSkipped(
  s: SpaceStore,
  id: string,
  reason: string,
): Promise<void> {
  await invoke(s, "email.markSkipped", { id, reason });
}

export async function retryEmailNotification(
  s: SpaceStore,
  row: typeof emailNotificationOutbox.$inferSelect,
  error: unknown,
): Promise<void> {
  await invoke(s, "email.retry", {
    id: row.id,
    attempts: row.attempts,
    error: error instanceof Error ? error.message : String(error),
  });
}
