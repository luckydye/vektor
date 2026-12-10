import { config } from "#config";
import { CANVAS_COMMENT_ASSISTANT } from "#canvas/comments.ts";
import { getUserIdsByEmail } from "#db/auth/users.ts";

import { listDocumentContributorIds } from "#db/space/auditLogs.ts";
import { listThreadParticipantIds } from "#db/space/comments.ts";
import { getEmailMutedUserIds } from "#db/space/emailNotificationPreferences.ts";
import {
  type EmailNotificationInit,
  insertEmailNotifications,
} from "#db/space/emailOutbox.ts";
import { getRevisionContent } from "#db/space/revisions.ts";
import { getUniqueMentionedEmails } from "#documents/mentions.ts";
import { isSerializedDocumentType } from "#documents/types.ts";
import type { Platform } from "#platform/platform.ts";
import { renderMessageMarkdown } from "#utils/markdown.ts";

async function mentionedUserIds(
  platform: Platform,
  html: string | null,
): Promise<string[]> {
  if (!html) return [];
  return getUserIdsByEmail(platform, getUniqueMentionedEmails(html));
}

async function enqueueRecipients(
  platform: Platform,
  spaceId: string,
  notification: EmailNotificationInit,
  recipientUserIds: Iterable<string>,
): Promise<number> {
  const appConfig = config();
  const deliveryConfigured =
    !!appConfig.EMAIL_FROM?.trim() && !!appConfig.SMTP_HOST?.trim();
  const developmentDelivery = import.meta.env.DEV || appConfig.NODE_ENV === "test";
  if (!deliveryConfigured && !developmentDelivery) return 0;

  const candidates = [...new Set(recipientUserIds)].filter(
    (userId) => userId !== notification.actorId,
  );
  const store = { platform, spaceId };
  const muted = await getEmailMutedUserIds(store, candidates, notification.documentId);

  return insertEmailNotifications(
    store,
    notification,
    candidates.filter((userId) => !muted.has(userId)),
  );
}

export async function enqueueDocumentPublishedEmails(
  platform: Platform,
  params: {
    spaceId: string;
    documentId: string;
    publicationId: number;
    revision: number;
    previousPublishedRevision: number | null;
    documentType: string | null | undefined;
    publishedContent: string;
    actorId: string;
  },
): Promise<number> {
  const store = { platform, spaceId: params.spaceId };
  const contentIsHtml = !isSerializedDocumentType(params.documentType);
  const [contributors, mentioned, previousContent] = await Promise.all([
    listDocumentContributorIds(store, params.documentId),
    contentIsHtml ? mentionedUserIds(platform, params.publishedContent) : [],
    !contentIsHtml || params.previousPublishedRevision === null
      ? null
      : getRevisionContent(store, params.documentId, params.previousPublishedRevision),
  ]);

  const carriedOver = new Set(await mentionedUserIds(platform, previousContent));
  const newlyMentioned = mentioned.filter((userId) => !carriedOver.has(userId));
  const announced = new Set(newlyMentioned);

  const source = {
    sourceId: String(params.publicationId),
    documentId: params.documentId,
    publishedRevision: params.revision,
    previousPublishedRevision: params.previousPublishedRevision,
    actorId: params.actorId,
  };

  const queued = await Promise.all([
    enqueueRecipients(
      platform,
      params.spaceId,
      { ...source, kind: "document_mention" },
      newlyMentioned,
    ),
    enqueueRecipients(
      platform,
      params.spaceId,
      { ...source, kind: "document_published" },
      [...contributors, ...mentioned].filter((userId) => !announced.has(userId)),
    ),
  ]);

  return queued[0] + queued[1];
}

export async function enqueueCommentCreatedEmails(
  platform: Platform,
  params: {
    spaceId: string;
    documentId: string;
    commentId: string;
    commentContent: string | null;
    commentReference: string | null;
    commentParentId: string | null;
    actorId: string;
  },
): Promise<number> {
  const store = { platform, spaceId: params.spaceId };
  const [contributors, threadParticipants, mentioned] = await Promise.all([
    listDocumentContributorIds(store, params.documentId),
    listThreadParticipantIds(
      store,
      params.documentId,
      params.commentReference,
      params.commentParentId,
    ),
    mentionedUserIds(
      platform,
      params.commentContent ? renderMessageMarkdown(params.commentContent) : null,
    ),
  ]);

  const announced = new Set(mentioned);
  const source = {
    sourceId: params.commentId,
    documentId: params.documentId,
    actorId: params.actorId,
  };

  const queued = await Promise.all([
    enqueueRecipients(
      platform,
      params.spaceId,
      { ...source, kind: "comment_mention" },
      mentioned,
    ),
    enqueueRecipients(
      platform,
      params.spaceId,
      { ...source, kind: "comment_created" },
      [...contributors, ...threadParticipants].filter(
        (userId) => userId !== CANVAS_COMMENT_ASSISTANT && !announced.has(userId),
      ),
    ),
  ]);

  return queued[0] + queued[1];
}

export async function enqueueJobNotificationEmail(
  platform: Platform,
  params: {
    spaceId: string;
    documentId: string;
    actorId: string;
  },
): Promise<number> {
  const appConfig = config();
  const deliveryConfigured =
    !!appConfig.EMAIL_FROM?.trim() && !!appConfig.SMTP_HOST?.trim();
  const developmentDelivery = import.meta.env.DEV || appConfig.NODE_ENV === "test";
  if (!deliveryConfigured && !developmentDelivery) return 0;

  const store = { platform, spaceId: params.spaceId };
  const muted = await getEmailMutedUserIds(store, [params.actorId], params.documentId);
  if (muted.has(params.actorId)) return 0;

  return insertEmailNotifications(
    store,
    {
      kind: "job_notification",
      sourceId: params.documentId,
      documentId: params.documentId,
      actorId: params.actorId,
    },
    [params.actorId],
  );
}
