import { verifyAccess } from "#acl/guards.ts";
import { Permission, ResourceType } from "#acl/permissions.ts";
import { config, getLocalOrigin } from "#config";
import { invoke } from "#core/client.ts";
import type { EmailNotificationOutbox } from "#core/types.ts";
import { propertyValueToText } from "#documents/properties.ts";
import { isSerializedDocumentType } from "#documents/types.ts";
import { appLogger } from "#observability/logger.ts";
import type { Services } from "#services/services.ts";
import type { SpaceWork } from "#services/spaceWorkType.ts";
import { getSpace } from "#spaces/spaces.ts";
import { isEmailDeliveryAvailable, sendEmail } from "./email.ts";
import { renderNotificationEmail } from "./render.ts";

function documentUrl(spaceSlug: string, documentSlug: string): string {
  const origin = config().SITE_URL || config().API_URL || getLocalOrigin();
  return new URL(
    `/${encodeURIComponent(spaceSlug)}/doc/${encodeURIComponent(documentSlug)}`,
    origin,
  ).toString();
}

function emailImageUrl(value: string | null | undefined): string | null {
  if (!value) return null;
  const origin = config().SITE_URL || config().API_URL || getLocalOrigin();
  try {
    const url = new URL(value, origin);
    return url.protocol === "https:" || url.protocol === "http:" ? url.toString() : null;
  } catch {
    return null;
  }
}

async function deliver(
  services: Pick<Services, "authDb" | "identity" | "mailer">,
  spaceId: string,
  notification: EmailNotificationOutbox,
): Promise<void> {
  if (
    await invoke(spaceId, "email.isMuted", {
      userId: notification.recipientUserId,
      documentId: notification.documentId,
    })
  ) {
    await invoke(spaceId, "email.markSkipped", {
      id: notification.id,
      reason: "Document muted",
    });
    return;
  }

  try {
    await verifyAccess(
      services,
      spaceId,
      { type: ResourceType.DOCUMENT, id: notification.documentId },
      notification.recipientUserId,
      Permission.VIEWER,
    );
  } catch {
    await invoke(spaceId, "email.markSkipped", {
      id: notification.id,
      reason: "Document access revoked",
    });
    return;
  }

  const [recipient, actor, doc, space] = await Promise.all([
    services.identity.users.get(notification.recipientUserId),
    services.identity.users.get(notification.actorId),
    invoke(spaceId, "documents.get", { id: notification.documentId }),
    getSpace(services, spaceId),
  ]);

  if (!recipient?.email || !recipient.emailVerified) {
    await invoke(spaceId, "email.markSkipped", {
      id: notification.id,
      reason: "No verified email",
    });
    return;
  }
  if (!doc || !space) {
    await invoke(spaceId, "email.markSkipped", {
      id: notification.id,
      reason: "Document unavailable",
    });
    return;
  }

  const titleValue = doc.properties.title;
  const title = titleValue ? propertyValueToText(titleValue).trim() : doc.slug;
  const aboutComment =
    notification.kind === "comment_created" || notification.kind === "comment_mention";
  const aboutPublication =
    notification.kind === "document_published" ||
    notification.kind === "document_mention";
  const publicationHasHtmlContent =
    aboutPublication && !isSerializedDocumentType(doc.type);
  const [commentRecord, publishedContent, previousPublishedContent] = await Promise.all([
    aboutComment
      ? invoke(spaceId, "comments.get", { id: notification.sourceId })
      : undefined,
    publicationHasHtmlContent && typeof notification.publishedRevision === "number"
      ? invoke(spaceId, "revisions.getContent", {
          documentId: notification.documentId,
          rev: notification.publishedRevision,
        })
      : undefined,
    publicationHasHtmlContent &&
    notification.kind === "document_published" &&
    typeof notification.previousPublishedRevision === "number"
      ? invoke(spaceId, "revisions.getContent", {
          documentId: notification.documentId,
          rev: notification.previousPublishedRevision,
        })
      : undefined,
  ]);
  if (aboutComment && !commentRecord) {
    await invoke(spaceId, "email.markSkipped", {
      id: notification.id,
      reason: "Comment unavailable",
    });
    return;
  }

  const rendered = renderNotificationEmail({
    notification,
    actorName: actor?.name || actor?.email || "Someone",
    actorImage: emailImageUrl(actor?.image),
    documentTitle: title || "Untitled",
    spaceName: space.name,
    documentUrl: documentUrl(space.slug, doc.slug),
    commentContent: commentRecord?.content,
    previousPublishedContent,
    publishedContent,
    recipientEmail: recipient.email,
    brandColor: space.preferences?.brandColor,
  });
  await sendEmail(services.mailer, { to: recipient.email, ...rendered });
  await invoke(spaceId, "email.markSent", { id: notification.id });
}

export const emailNotificationWork: SpaceWork = {
  name: "email notifications",
  async run(services, spaceId) {
    if (!isEmailDeliveryAvailable(services.mailer)) return;
    for (const notification of await invoke(spaceId, "email.claimDue")) {
      try {
        await deliver(services, spaceId, notification);
      } catch (error) {
        await invoke(spaceId, "email.retry", {
          id: notification.id,
          attempts: notification.attempts,
          error: error instanceof Error ? error.message : String(error),
        });
        appLogger.warn("Email notification delivery failed", {
          error,
          spaceId,
          notificationId: notification.id,
          attempts: notification.attempts + 1,
        });
      }
    }
  },
  nextAt: async (services, spaceId) =>
    isEmailDeliveryAvailable(services.mailer)
      ? await invoke(spaceId, "email.nextAt")
      : null,
};
