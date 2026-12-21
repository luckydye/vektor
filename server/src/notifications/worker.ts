import { eq } from "drizzle-orm";
import { verifyAccess } from "#acl/guards.ts";
import { Permission, ResourceType } from "#acl/permissions.ts";
import { config, getLocalOrigin } from "#config";
import { invoke } from "#core/client.ts";
import type { EmailNotificationOutbox } from "#core/types.ts";
import { getAuthDb } from "#db/client/db.ts";
import { one } from "#db/client/query.ts";
import { user } from "#db/schema/auth.ts";
import { propertyValueToText } from "#documents/properties.ts";
import { isSerializedDocumentType } from "#documents/types.ts";
import { appLogger } from "#observability/logger.ts";
import type { Platform } from "#platform/platform.ts";
import type { SpaceWork } from "#platform/spaceWorkType.ts";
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
  platform: Platform,
  spaceId: string,
  notification: EmailNotificationOutbox,
): Promise<void> {
  const store = { platform, spaceId };
  if (
    await invoke(store, "email.isMuted", {
      userId: notification.recipientUserId,
      documentId: notification.documentId,
    })
  ) {
    await invoke(store, "email.markSkipped", {
      id: notification.id,
      reason: "Document muted",
    });
    return;
  }

  try {
    await verifyAccess(
      platform,
      spaceId,
      { type: ResourceType.DOCUMENT, id: notification.documentId },
      notification.recipientUserId,
      Permission.VIEWER,
    );
  } catch {
    await invoke(store, "email.markSkipped", {
      id: notification.id,
      reason: "Document access revoked",
    });
    return;
  }

  const authDb = getAuthDb(platform);
  const [recipient, actor, doc, space] = await Promise.all([
    one(
      authDb
        .select({ email: user.email, emailVerified: user.emailVerified })
        .from(user)
        .where(eq(user.id, notification.recipientUserId)),
    ),
    one(
      authDb
        .select({ name: user.name, email: user.email, image: user.image })
        .from(user)
        .where(eq(user.id, notification.actorId)),
    ),
    invoke({ platform, spaceId }, "documents.get", { id: notification.documentId }),
    getSpace(platform, spaceId),
  ]);

  if (!recipient?.email || !recipient.emailVerified) {
    await invoke(store, "email.markSkipped", {
      id: notification.id,
      reason: "No verified email",
    });
    return;
  }
  if (!doc || !space) {
    await invoke(store, "email.markSkipped", {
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
      ? invoke(store, "comments.get", { id: notification.sourceId })
      : undefined,
    publicationHasHtmlContent && typeof notification.publishedRevision === "number"
      ? invoke(store, "revisions.getContent", {
          documentId: notification.documentId,
          rev: notification.publishedRevision,
        })
      : undefined,
    publicationHasHtmlContent &&
    notification.kind === "document_published" &&
    typeof notification.previousPublishedRevision === "number"
      ? invoke(store, "revisions.getContent", {
          documentId: notification.documentId,
          rev: notification.previousPublishedRevision,
        })
      : undefined,
  ]);
  if (aboutComment && !commentRecord) {
    await invoke(store, "email.markSkipped", {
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
  await sendEmail(platform, { to: recipient.email, ...rendered });
  await invoke(store, "email.markSent", { id: notification.id });
}

export const emailNotificationWork: SpaceWork = {
  name: "email notifications",
  async run(store) {
    if (!isEmailDeliveryAvailable(store.platform)) return;
    for (const notification of await invoke(store, "email.claimDue")) {
      try {
        await deliver(store.platform, store.spaceId, notification);
      } catch (error) {
        await invoke(store, "email.retry", {
          id: notification.id,
          attempts: notification.attempts,
          error: error instanceof Error ? error.message : String(error),
        });
        appLogger.warn("Email notification delivery failed", {
          error,
          spaceId: store.spaceId,
          notificationId: notification.id,
          attempts: notification.attempts + 1,
        });
      }
    }
  },
  nextAt: async (store) =>
    isEmailDeliveryAvailable(store.platform) ? await invoke(store, "email.nextAt") : null,
};
