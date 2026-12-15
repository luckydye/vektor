import { useLocation, useNavigate } from "@solidjs/router";
import { createMemo, createSignal, For, onCleanup, onMount, Show } from "solid-js";
import { useSpace } from "#composeables/useSpace.ts";
import { useTemplates } from "#composeables/useTemplates.ts";
import { useToast } from "#composeables/useToast.ts";
import { useTranslation } from "#composeables/useTranslation.ts";
import type { DocumentTemplate } from "#documents/templates.ts";
import { insertTemplateContent } from "#editor/templates.ts";
import type { TranslationKey } from "#utils/lang.ts";
import {
  isRepositoryCreationEnabled,
  isWorkflowCreationEnabled,
} from "#utils/spacePreferences.ts";
import { Icon, type IconName } from "./Icon.tsx";

type DocumentType = "document" | "canvas" | "workflow" | "database" | "repository";

const documentOptions: Array<{
  type: DocumentType;
  title: TranslationKey;
  description: string;
  icon: IconName;
}> = [
  {
    type: "document",
    title: "Document",
    description: "Write rich text with headings, lists and collaborative editing.",
    icon: "document",
  },
  {
    type: "canvas",
    title: "Canvas",
    description: "Visualize ideas and connect things on a flexible canvas.",
    icon: "canvas",
  },
  {
    type: "workflow",
    title: "Workflow",
    description: "Map steps and automate processes with ease.",
    icon: "bolt",
  },
  {
    type: "database",
    title: "Database",
    description: "Organize and manage data in structured tables.",
    icon: "database",
  },
  {
    type: "repository",
    title: "Repository",
    description: "Host code with git, and browse it here.",
    icon: "repository",
  },
];

interface Props {
  onDismiss?: () => void;
}

export function NewDocumentPicker(props: Props) {
  const t = useTranslation();

  const navigate = useNavigate();
  const location = useLocation();
  const { currentSpace } = useSpace();
  const { templates } = useTemplates();
  const toast = useToast();
  const [visible, setVisible] = createSignal(true);

  const availableDocumentOptions = createMemo(() =>
    documentOptions.filter((option) => {
      if (option.type === "workflow") {
        return isWorkflowCreationEnabled(currentSpace()?.preferences);
      }
      if (option.type === "repository") {
        return isRepositoryCreationEnabled(currentSpace()?.preferences);
      }
      return true;
    }),
  );

  function focusEditor() {
    const editorEl = document.querySelector("document-view") as HTMLElement | null;
    editorEl?.focus();
  }

  function dismiss() {
    if (!visible()) return;
    setVisible(false);
    props.onDismiss?.();
  }

  function selectType(type: DocumentType) {
    const query = new URLSearchParams(location.search);
    query.set("type", type);
    navigate(`/new?${query.toString()}`);
  }

  async function selectTemplate(template: DocumentTemplate) {
    dismiss();
    focusEditor();

    if (!(await insertTemplateContent(template.content))) {
      toast.error(t("Failed to insert the template"));
    }
  }

  function handleKeyDown(e: KeyboardEvent) {
    if (!visible()) return;
    if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      dismiss();
      focusEditor();
    }
  }

  onMount(() => {
    window.addEventListener("keydown", handleKeyDown, { capture: true });
    onCleanup(() => {
      window.removeEventListener("keydown", handleKeyDown, { capture: true });
    });
  });

  return (
    <div
      hidden={!visible()}
      class="flex min-h-full justify-center px-6 py-10 max-md:px-4 max-md:py-6"
      aria-label={t("Select document type")}
    >
      <div class="w-full max-w-[920px]">
        <div class="mb-8">
          <h1 class="font-semibold text-ink text-title tracking-[-0.02em]">
            {t("New document")}
          </h1>
          <p class="mt-2 text-ink-muted text-ui">
            {t("Choose a format to get started.")}
          </p>
        </div>

        <div class="grid grid-cols-1 gap-3 md:grid-cols-2">
          <For each={availableDocumentOptions()}>
            {(option) => {
              const primary = option.type === "document";
              return (
                <button
                  type="button"
                  class={`group flex min-w-0 cursor-pointer items-start gap-4 rounded-card border border-line bg-surface p-5 text-left transition-colors hover:border-line-strong hover:bg-surface-hover focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-2 max-sm:p-4 ${primary ? "md:col-span-2" : ""}`}
                  onClick={() => selectType(option.type)}
                >
                  <span class="flex h-11 w-11 shrink-0 items-center justify-center rounded-control bg-accent-soft text-accent-text transition-colors group-hover:bg-accent-softer">
                    <Icon class="h-5 w-5" name={option.icon} />
                  </span>
                  <span class="min-w-0 pt-0.5">
                    <span class="block font-semibold text-ink text-ui-lg">
                      {t(option.title)}
                    </span>
                    <span class="mt-1 block text-ink-muted text-ui-sm leading-relaxed">
                      {t(option.description)}
                    </span>
                  </span>
                </button>
              );
            }}
          </For>
        </div>

        <Show when={templates().length > 0}>
          <div class="mt-10">
            <h2 class="mb-3 font-semibold text-ink text-ui-lg">
              {t("Start from a template")}
            </h2>

            <div class="grid grid-cols-1 gap-2 md:grid-cols-2 xl:grid-cols-3">
              <For each={templates()}>
                {(template) => (
                  <button
                    type="button"
                    class="flex cursor-pointer items-start gap-3 rounded-control border border-line bg-surface p-3 text-left transition-colors hover:border-line-strong hover:bg-surface-hover focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-2"
                    onClick={() => void selectTemplate(template)}
                  >
                    <span class="flex h-8 w-8 shrink-0 items-center justify-center rounded-control bg-accent-soft text-accent-text">
                      <Icon class="h-4 w-4" name="document" />
                    </span>
                    <span class="min-w-0">
                      <span class="block truncate font-medium text-ink text-ui">
                        {template.title}
                      </span>
                      <Show when={template.description}>
                        <span class="mt-0.5 line-clamp-2 block text-ink-subtle text-ui-sm leading-5">
                          {template.description}
                        </span>
                      </Show>
                    </span>
                  </button>
                )}
              </For>
            </div>
          </div>
        </Show>
      </div>
    </div>
  );
}
