import { createSignal, For, onMount, Show } from "solid-js";
import { useTranslation } from "#composeables/useTranslation.ts";
import type { TranslationKey } from "#utils/lang.ts";
import { Button } from "./Button.tsx";
import { Icon, type IconName } from "./Icon.tsx";

const EXAMPLES: Array<{ label: TranslationKey; request: TranslationKey }> = [
  {
    label: "Track my tasks",
    request:
      "I want to track my tasks: what is open, what I am working on and what is done, each with a due date.",
  },
  {
    label: "Plan a project with my team",
    request:
      "We want to plan a project as a team: tasks with an owner, a status and a due date, and an overview of what is late.",
  },
  {
    label: "Collect our knowledge",
    request:
      "We want one place for what our team knows: how-tos, decisions and who to ask.",
  },
];

interface Props {
  canEdit: boolean;
  /** Undefined while it is not known yet. */
  hasModel: boolean | undefined;
  isStarting: boolean;
  /** Where to install an extension that connects a model, for those who may. */
  extensionsHref: string | null;
  inviteHref: string | null;
  newDocumentHref: (type: "document" | "database" | "canvas") => string;
  onStart: (request: string) => void;
}

/** What an empty space opens with: say what it is for, or start by hand. */
export function SpaceStart(props: Props) {
  const t = useTranslation();
  const [request, setRequest] = createSignal("");
  let field: HTMLTextAreaElement | undefined;

  function submit() {
    if (request().trim() && !props.isStarting) props.onStart(request().trim());
  }

  function choose(example: TranslationKey) {
    setRequest(t(example));
    field?.focus();
  }

  onMount(() => {
    if (window.matchMedia("(hover: hover)").matches) field?.focus();
  });

  const card = (href: string, icon: IconName, title: string, description: string) => (
    <a
      href={href}
      class="flex min-w-0 items-start gap-3 rounded-card border border-line bg-surface p-4 transition-colors hover:border-line-strong hover:bg-surface-hover focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-2"
    >
      <span class="flex h-9 w-9 shrink-0 items-center justify-center rounded-control bg-accent-soft text-accent-text">
        <Icon class="h-4 w-4" name={icon} />
      </span>
      <span class="min-w-0">
        <span class="block font-semibold text-ink text-ui">{title}</span>
        <span class="mt-0.5 block text-ink-muted text-ui-sm">{description}</span>
      </span>
    </a>
  );

  return (
    <Show
      when={props.canEdit}
      fallback={
        <div class="m-auto max-w-[28rem] text-center text-ui">
          <h1 class="font-semibold text-ink text-title-sm">{t("Nothing here yet")}</h1>
          <p class="mt-2 text-ink-muted">
            {t("Documents and apps show up here once somebody adds them.")}
          </p>
        </div>
      }
    >
      <div class="m-auto flex w-full max-w-[44rem] flex-col gap-8 py-8">
        <div>
          <h1 class="font-semibold text-ink text-title tracking-[-0.02em]">
            {props.hasModel === false
              ? t("How do you want to start?")
              : t("What do you need this space for?")}
          </h1>
          <Show when={props.hasModel}>
            <p class="mt-2 text-ink-muted text-ui">
              {t(
                "Describe it, and a bot builds a first version. You can change everything afterwards.",
              )}
            </p>
            <form
              class="mt-5 rounded-card border border-line-strong bg-surface p-3 shadow-e1 transition-colors focus-within:border-accent focus-within:ring-2 focus-within:ring-accent/15"
              onSubmit={(event) => {
                event.preventDefault();
                submit();
              }}
            >
              <textarea
                ref={field}
                rows={3}
                class="block w-full resize-none bg-transparent p-1 text-ink text-ui-lg outline-none placeholder:text-ink-subtle"
                aria-label={t("What do you need this space for?")}
                placeholder={t("I want to…")}
                value={request()}
                disabled={props.isStarting}
                onInput={(event) => setRequest(event.currentTarget.value)}
                onKeyDown={(event) => {
                  if (event.key !== "Enter" || event.shiftKey || event.isComposing)
                    return;
                  event.preventDefault();
                  submit();
                }}
              />
              <div class="mt-2 flex justify-end">
                <Button
                  type="submit"
                  text={props.isStarting ? t("Starting…") : t("Build it")}
                  disabled={props.isStarting || !request().trim()}
                />
              </div>
            </form>
            <div class="mt-3 flex flex-wrap gap-2">
              <For each={EXAMPLES}>
                {(example) => (
                  <button
                    type="button"
                    class="cursor-pointer rounded-pill border border-line bg-surface px-3 py-1.5 text-ink-muted text-ui-sm transition-colors hover:border-line-strong hover:bg-surface-hover hover:text-ink"
                    disabled={props.isStarting}
                    onClick={() => choose(example.request)}
                  >
                    {t(example.label)}
                  </button>
                )}
              </For>
            </div>
          </Show>
        </div>

        <section>
          <Show when={props.hasModel}>
            <h2 class="mb-3 text-ink-subtle text-ui">{t("Or start by hand")}</h2>
          </Show>
          <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
            {card(
              props.newDocumentHref("document"),
              "document",
              t("Write a document"),
              t("Notes, guides and plans, together with others."),
            )}
            {card(
              props.newDocumentHref("database"),
              "database",
              t("Create a database"),
              t("Tasks, contacts or anything else that fits a table."),
            )}
            {card(
              props.newDocumentHref("canvas"),
              "canvas",
              t("Sketch on a canvas"),
              t("Arrange ideas, images and diagrams freely."),
            )}
            <Show when={props.inviteHref}>
              {(href) =>
                card(
                  href(),
                  "users",
                  t("Invite people"),
                  t("Give your team access to this space."),
                )
              }
            </Show>
          </div>
        </section>

        <Show when={props.hasModel === false}>
          <div class="rounded-card border border-line border-dashed p-4 text-ui">
            <p class="font-semibold text-ink">{t("Let a bot build it for you")}</p>
            <p class="mt-1 text-ink-muted">
              {t(
                "Bots need an AI model. Whoever runs this server can set one up, or you connect your own through an extension that offers one.",
              )}
            </p>
            <Show when={props.extensionsHref}>
              {(href) => (
                <a class="mt-3 inline-block button-link" href={href()}>
                  {t("Open extensions")}
                </a>
              )}
            </Show>
          </div>
        </Show>
      </div>
    </Show>
  );
}
