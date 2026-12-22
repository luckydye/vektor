import { For } from "solid-js";
import { useTranslation } from "#composeables/useTranslation.ts";
import type { availableDocumentTypes, DocumentType } from "./documentTypes.ts";
import { Icon } from "./Icon.tsx";

interface Props {
  types: ReturnType<typeof availableDocumentTypes>;
  hrefOf: (type: DocumentType) => string;
}

/** One click to a new document of each kind. */
export function CreateShortcuts(props: Props) {
  const t = useTranslation();
  return (
    <section class="flex flex-col gap-3">
      <h2 class="text-ink-subtle text-ui-lg">{t("Create")}</h2>
      <div class="grid grid-cols-[repeat(auto-fit,minmax(9rem,1fr))] gap-2">
        <For each={props.types}>
          {({ type, title, description, icon }) => (
            <a
              href={props.hrefOf(type)}
              title={t(description)}
              class="flex min-h-11 min-w-0 items-center gap-2.5 rounded-card border border-line bg-surface px-3 py-2.5 font-medium text-ink-muted text-ui transition-colors hover:border-line-strong hover:bg-surface-hover hover:text-ink"
            >
              <Icon class="h-4 w-4 shrink-0 text-accent-text" name={icon} />
              <span class="truncate">{t(title)}</span>
            </a>
          )}
        </For>
      </div>
    </section>
  );
}
