import type { SpaceInvitation } from "#acl/invitations.ts";
import { appLogger } from "#observability/logger.ts";
import type { Services } from "#services/services.ts";
import { getSpace } from "#spaces/spaces.ts";
import { appUrl, isEmailDeliveryAvailable, sendEmail } from "./email.ts";
import { renderSpaceInvitationEmail } from "./render.ts";

type EmailStatus = "sent" | "failed" | "unavailable";

/** Sends while the inviter waits, so they learn at once when the mail does not go out. */
export async function sendSpaceInvitationEmail(
  services: Pick<Services, "authDb" | "identity" | "mailer">,
  { id, spaceId, email, permission }: SpaceInvitation,
  inviter: { name: string; email: string },
): Promise<EmailStatus> {
  if (!isEmailDeliveryAvailable(services.mailer)) return "unavailable";

  const space = await getSpace(services, spaceId);
  if (!space) throw new Error(`Space ${spaceId} not found`);
  const mail = renderSpaceInvitationEmail({
    actorName: inviter.name || inviter.email,
    spaceName: space.name,
    invitationUrl: appUrl(`/spaces?invitation=${id}`),
    role: permission,
    brandColor: space.preferences?.brandColor,
  });
  try {
    await sendEmail(services.mailer, { to: email, ...mail });
    return "sent";
  } catch (error) {
    appLogger.warn("Sending an invitation failed", { spaceId, invitationId: id, error });
    return "failed";
  }
}
