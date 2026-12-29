import { useNavigate } from "@solidjs/router";
import { createEffect, createSignal, on, Show } from "solid-js";
import { Dynamic } from "solid-js/web";
import { api } from "#api/client.ts";
import { cn } from "#utils/cn.ts";
import { Icon } from "./Icon.tsx";

interface Props {
  title: string;
  spaceId?: string;
  documentId?: string;
  initialEditMode?: boolean;
  canEdit?: boolean;
  variant?: "display" | "breadcrumb";
  onTitleUpdated?: (title: string) => void;
}

export async function saveDocumentTitle(
  spaceId: string,
  documentId: string,
  title: string,
  navigate: (path: string, options: { replace: boolean }) => void,
) {
  const data = await api.document.patch(spaceId, documentId, {
    properties: { title: { value: title } },
  });
  if (data.slug && /\/doc\/[^/]+/.test(window.location.pathname)) {
    navigate(`/doc/${data.slug}`, { replace: true });
  }
}

export function TitleEditor(props: Props) {
  const navigate = useNavigate();
  const [localTitle, setLocalTitle] = createSignal(props.title);
  const [isEditing, setIsEditing] = createSignal(
    Boolean(props.initialEditMode && props.canEdit),
  );
  let inputEl: HTMLInputElement | undefined;

  createEffect(
    on(
      () => props.title,
      (next) => setLocalTitle(next),
      { defer: true },
    ),
  );

  createEffect(() => {
    if (!isEditing()) return;
    inputEl?.focus({ preventScroll: true });
  });

  function startEditing() {
    if (!props.canEdit) return;
    setIsEditing(true);
  }

  function cancelEditing() {
    setLocalTitle(props.title);
    setIsEditing(false);
  }

  async function updateTitle() {
    if (localTitle() !== props.title) {
      if (!props.canEdit) {
        setLocalTitle(props.title);
        setIsEditing(false);
        return;
      }
      props.onTitleUpdated?.(localTitle());
      window.dispatchEvent(
        new CustomEvent("title-changed", { detail: { title: localTitle() } }),
      );

      if (!props.documentId) {
        window.dispatchEvent(
          new CustomEvent("pending-title-changed", { detail: { title: localTitle() } }),
        );
        return;
      }

      try {
        if (!props.spaceId) throw new Error("No space selected");
        await saveDocumentTitle(props.spaceId, props.documentId, localTitle(), navigate);
      } catch (error) {
        console.error("Error saving title:", error);
      }
    }
    setIsEditing(false);
  }

  const variant = () => props.variant ?? "display";
  const titleTag = () => (variant() === "breadcrumb" ? "span" : "h1");
  const displayClasses = () =>
    variant() === "breadcrumb"
      ? "group flex h-7 items-center rounded-md px-2 pt-px font-normal text-ink transition-[background-color,box-shadow]"
      : "group flex items-center gap-2 rounded-control px-1 font-semibold text-title text-ink transition-colors";
  const inputClasses = () =>
    variant() === "breadcrumb"
      ? "h-7 [field-sizing:content] rounded-md bg-surface px-2 font-normal text-ink outline-none ring-1 ring-accent ring-inset transition-[background-color,box-shadow] placeholder:text-ink-subtle"
      : "flex-1 rounded-control bg-surface-sunken px-1 font-semibold text-title text-ink outline-none transition-[background-color,box-shadow] placeholder:text-ink-subtle focus:ring-2 focus:ring-accent/30";

  return (
    <div
      class={cn(
        "flex min-w-0 items-center",
        variant() === "display" && "-ml-1 flex-1 gap-3",
      )}
    >
      <Show
        when={isEditing()}
        fallback={
          <div data-document-id={props.documentId} class="pointer-events-auto">
            <Dynamic
              component={titleTag()}
              class={displayClasses()}
              classList={{
                "cursor-text hover:bg-surface hover:ring-1 hover:ring-line-strong hover:ring-inset":
                  props.canEdit && variant() === "breadcrumb",
                "cursor-text hover:bg-surface-hover":
                  props.canEdit && variant() !== "breadcrumb",
                "cursor-default": !props.canEdit,
              }}
              title={localTitle()}
              onDblClick={() => props.canEdit && startEditing()}
            >
              <span>{localTitle() || "Untitled Document"}</span>
              <Show when={props.canEdit && variant() !== "breadcrumb"}>
                <Icon
                  name="edit-entry"
                  class="h-4 w-4 shrink-0 text-ink-subtle opacity-0 transition-opacity duration-150 group-hover:opacity-100"
                />
              </Show>
            </Dynamic>
          </div>
        }
      >
        <input
          ref={inputEl}
          type="text"
          placeholder="Untitled Document"
          class={cn("pointer-events-auto", inputClasses())}
          value={localTitle()}
          onInput={(event) => setLocalTitle(event.currentTarget.value)}
          onBlur={updateTitle}
          onKeyDown={(event) => {
            if (event.key === "Enter") void updateTitle();
            else if (event.key === "Escape") {
              event.preventDefault();
              cancelEditing();
            }
          }}
        />
      </Show>
    </div>
  );
}
