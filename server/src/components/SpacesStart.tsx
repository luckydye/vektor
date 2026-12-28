import { type JSX, Show } from "solid-js";
import { useTranslation } from "#composeables/useTranslation.ts";
import { Button } from "./Button.tsx";

/** Where somebody without a space, or with an invitation to answer, gets going. */
export function SpacesStart(props: {
  /** The space to go on to; null for somebody who has none. */
  continueHref: string | null;
  canCreate: boolean;
  onCreate: () => void;
  profile: JSX.Element;
  /** The invitations. */
  children: JSX.Element;
}) {
  const t = useTranslation();

  return (
    <main class="flex min-h-dvh flex-col">
      <header class="flex items-center justify-between p-4">
        <img
          src="/favicon_dark.png"
          alt="Vektor"
          class="app-logo-mark-light h-7 w-7 object-contain"
        />
        <img
          src="/favicon_light.png"
          alt="Vektor"
          class="app-logo-mark-dark h-7 w-7 object-contain"
        />
        <div class="relative flex-none">{props.profile}</div>
      </header>
      <div class="mx-auto flex w-full max-w-[30rem] flex-1 flex-col justify-center gap-6 px-6 pb-24">
        {props.children}
        <Show
          when={props.continueHref}
          fallback={
            <div class="flex flex-col items-center gap-4 rounded-card border border-line bg-surface-elevated p-8 text-center">
              <p class="text-ink-muted text-ui">
                {t("You are not a member of any space yet.")}
              </p>
              <Show when={props.canCreate}>
                <Button
                  icon="add"
                  text={t("Create new Space")}
                  onClick={props.onCreate}
                />
              </Show>
            </div>
          }
        >
          {(href) => (
            <a href={href()} class="button-link button-link-muted self-center text-ui">
              {t("Continue")}
            </a>
          )}
        </Show>
      </div>
    </main>
  );
}
