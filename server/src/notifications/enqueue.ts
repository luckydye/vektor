import type { Identity } from "@vektorapp/identity";
import { CANVAS_COMMENT_ASSISTANT } from "#canvas/comments.ts";
import { invoke } from "#core/client.ts";
import type { EmailNotificationInit } from "#core/types.ts";

import { getUniqueMentionedEmails } from "#documents/mentions.ts";
import { isSerializedDocumentType } from "#documents/types.ts";
import type { Mailer, Services } from "#services/services.ts";
import { renderMessageMarkdown } from "#utils/markdown.ts";
import { isEmailDeliveryAvailable } from "./email.ts";

async function mentionedUserIds(
  identity: Identity,
  html: string | null,
): Promise<string[]> {
  if (!html) return [];
  return identity.users.idsByEmail(getUniqueMentionedEmails(html));
}

async function enqueueRecipients(
  mailer: Mailer,
  spaceId: string,
  notification: EmailNotificationInit,
  recipientUserIds: Iterable<string>,
): Promise<number> {
  if (!isEmailDeliveryAvailable(mailer)) return 0;

  const candidates = [...new Set(recipientUserIds)].filter(
    (userId) => userId !== notification.actorId,
  );
  const muted = new Set(
    await invoke(spaceId, "email.mutedUserIds", {
      userIds: candidates,
      documentId: notification.documentId,
    }),
  );

  return invoke(spaceId, "email.insertNotifications", {
    notification,
    recipientUserIds: candidates.filter((userId) => !muted.has(userId)),
  });
}

export async function enqueueDocumentPublishedEmails(
  { identity, mailer }: Pick<Services, "identity" | "mailer">,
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
  const contentIsHtml = !isSerializedDocumentType(params.documentType);
  const [contributors, mentioned, previousContent] = await Promise.all([
    invoke(params.spaceId, "audit.contributorIds", { documentId: params.documentId }),
    contentIsHtml ? mentionedUserIds(identity, params.publishedContent) : [],
    !contentIsHtml || params.previousPublishedRevision === null
      ? null
      : invoke(params.spaceId, "revisions.getContent", {
          documentId: params.documentId,
          rev: params.previousPublishedRevision,
        }),
  ]);

  const carriedOver = new Set(await mentionedUserIds(identity, previousContent));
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
      mailer,
      params.spaceId,
      { ...source, kind: "document_mention" },
      newlyMentioned,
    ),
    enqueueRecipients(
      mailer,
      params.spaceId,
      { ...source, kind: "document_published" },
      [...contributors, ...mentioned].filter((userId) => !announced.has(userId)),
    ),
  ]);

  return queued[0] + queued[1];
}

export async function enqueueCommentCreatedEmails(
  { identity, mailer }: Pick<Services, "identity" | "mailer">,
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
  const [contributors, threadParticipants, mentioned] = await Promise.all([
    invoke(params.spaceId, "audit.contributorIds", { documentId: params.documentId }),
    invoke(params.spaceId, "comments.threadParticipants", {
      documentId: params.documentId,
      reference: params.commentReference,
      parentId: params.commentParentId,
    }),
    mentionedUserIds(
      identity,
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
      mailer,
      params.spaceId,
      { ...source, kind: "comment_mention" },
      mentioned,
    ),
    enqueueRecipients(
      mailer,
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
  mailer: Mailer,
  params: {
    spaceId: string;
    documentId: string;
    actorId: string;
  },
): Promise<number> {
  if (!isEmailDeliveryAvailable(mailer)) return 0;

  const { actorId: userId, documentId } = params;
  if (await invoke(params.spaceId, "email.isMuted", { userId, documentId })) return 0;

  return invoke(params.spaceId, "email.insertNotifications", {
    notification: {
      kind: "job_notification",
      sourceId: params.documentId,
      documentId: params.documentId,
      actorId: params.actorId,
    },
    recipientUserIds: [params.actorId],
  });
}
