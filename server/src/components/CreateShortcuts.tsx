import "@atrium-ui/elements/popover";
import { For } from "solid-js";
import { useTranslation } from "#composeables/useTranslation.ts";
import type { availableDocumentTypes, DocumentType } from "./documentTypes.ts";
import { Icon } from "./Icon.tsx";

interface Props {
  types: ReturnType<typeof availableDocumentTypes>;
  hrefOf: (type: DocumentType) => string;
}

/** Primary Create button with a menu for each available document type. */
export function CreateShortcuts(props: Props) {
  const t = useTranslation();
  return (
    <a-popover-trigger class="group relative z-10 inline-flex shrink-0">
      <button
        slot="trigger"
        type="button"
        class="button-secondary border-line-strong bg-surface-elevated px-3"
      >
        <span>{t("Create")}</span>
        <svg
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          stroke-width="1.6"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
          class="ml-1.5 h-3 w-3 text-ink-subtle transition-transform duration-150 group-[[opened]]:rotate-180"
        >
          <path d="m4.5 6.5 3.5 3.5 3.5-3.5" />
        </svg>
      </button>

      <a-popover class="group popover-sheet" placements="bottom-end">
        <div class="w-[220px] py-1.5 max-md:w-full max-md:py-0">
          <div class="surface-menu flex origin-top-right scale-95 flex-col gap-0.5 rounded-panel p-1.5 opacity-0 transition-[scale,opacity] duration-150 ease-out group-[[enabled]]:scale-100 group-[[enabled]]:opacity-100 max-md:w-full max-md:bg-surface max-md:shadow-none">
            <For each={props.types}>
              {({ type, title, icon }) => (
                <a href={props.hrefOf(type)} class="menu-item">
                  <Icon class="h-4 w-4 shrink-0" name={icon} />
                  <span class="font-medium text-ink text-ui">{t(title)}</span>
                </a>
              )}
            </For>
          </div>
        </div>
      </a-popover>
    </a-popover-trigger>
  );
}
