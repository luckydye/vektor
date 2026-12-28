import { For } from "solid-js";
import type { ReceivedInvitation } from "#api/client.ts";
import { useLocale, useTranslation } from "#composeables/useTranslation.ts";
import { roleLabel } from "#utils/accessToken.ts";
import { Button } from "./Button.tsx";
import { SpaceLogo } from "./SpaceLogo.tsx";

export function SpaceInvitations(props: {
  invitations: ReceivedInvitation[];
  /** The one being answered, whose buttons rest meanwhile. */
  answering: string | null;
  onAccept: (invitation: ReceivedInvitation) => void;
  onDecline: (invitation: ReceivedInvitation) => void;
}) {
  const t = useTranslation();
  const lang = useLocale();

  return (
    <section class="space-y-3xs">
      <h2 class="font-medium text-ink-muted text-size-small">{t("Invitations")}</h2>
      <ul class="divide-y divide-line rounded-card border border-line bg-surface-elevated">
        <For each={props.invitations}>
          {(invitation) => (
            <li class="flex flex-wrap items-center gap-x-3 gap-y-3 p-3">
              <div
                class="flex h-10 w-10 flex-none items-center justify-center overflow-hidden rounded-control"
                style={
                  invitation.space.logoSvg
                    ? undefined
                    : { "background-color": invitation.space.color }
                }
              >
                <SpaceLogo
                  logoSvg={invitation.space.logoSvg}
                  class="h-full w-full object-cover"
                />
              </div>
              <div class="min-w-0 flex-1 basis-40">
                <p class="truncate font-semibold text-ink text-ui">
                  {invitation.space.name}
                </p>
                <p class="text-ink-muted text-ui-sm">
                  {t("Invited by {name}").replace(
                    "{name}",
                    () => invitation.invitedBy ?? t("Someone"),
                  )}
                  {" · "}
                  {roleLabel(invitation.role, lang)}
                </p>
              </div>
              <div class="flex flex-none gap-2 max-sm:w-full max-sm:*:flex-1 max-sm:*:justify-center">
                <Button
                  variant="secondary"
                  text={t("Decline")}
                  disabled={props.answering === invitation.id}
                  onClick={() => props.onDecline(invitation)}
                />
                <Button
                  text={t("Accept")}
                  disabled={props.answering === invitation.id}
                  onClick={() => props.onAccept(invitation)}
                />
              </div>
            </li>
          )}
        </For>
      </ul>
    </section>
  );
}
