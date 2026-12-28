import { Show } from "solid-js";
import { isServer } from "solid-js/web";
import type { ReceivedInvitation } from "#api/client.ts";
import { useSpaceInvitations } from "#composeables/useSpaceInvitations.ts";
import { useToast } from "#composeables/useToast.ts";
import { useTranslation } from "#composeables/useTranslation.ts";
import { spaceUrl } from "#utils/spaceAddress.ts";
import { SpaceInvitations } from "./SpaceInvitations.tsx";

/** The caller's open invitations, and a word on the one their link named if it is gone. */
export function ReceivedInvitations() {
  const t = useTranslation();
  const toast = useToast();
  const { invitations, answering, linkIsDead, accept, decline } = useSpaceInvitations(
    isServer ? null : new URLSearchParams(window.location.search).get("invitation"),
  );

  async function acceptInvitation(invitation: ReceivedInvitation) {
    try {
      await accept(invitation);
      window.location.href = spaceUrl(invitation.space.slug, "/");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t("Failed to accept"));
    }
  }

  async function declineInvitation(invitation: ReceivedInvitation) {
    try {
      await decline(invitation);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t("Failed to decline"));
    }
  }

  return (
    <>
      <Show when={linkIsDead()}>
        <p class="rounded-card border border-line bg-surface-sunken p-3 text-ink-muted text-ui-sm">
          {t(
            "This invitation is no longer open, or it was sent to another email address than the one you are signed in with.",
          )}
        </p>
      </Show>
      <Show when={invitations().length > 0}>
        <SpaceInvitations
          invitations={invitations()}
          answering={answering()}
          onAccept={(invitation) => void acceptInvitation(invitation)}
          onDecline={(invitation) => void declineInvitation(invitation)}
        />
      </Show>
    </>
  );
}
