import { useNavigate } from "@solidjs/router";
import { createEffect, createSignal, on, Show } from "solid-js";
import { Dynamic } from "solid-js/web";
import { api } from "#api/client.ts";
import { cn } from "#utils/cn.ts";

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
      ? "flex h-7 items-center rounded-md px-2 font-normal text-ink transition-colors"
      : "flex items-center gap-3 px-1 font-semibold text-title text-ink";
  const inputClasses = () =>
    variant() === "breadcrumb"
      ? "h-7 [field-sizing:content] rounded-md bg-surface-sunken px-2 font-normal text-ink outline-none transition-[background-color,box-shadow] placeholder:text-ink-subtle focus:ring-2 focus:ring-accent/30"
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
                "cursor-text hover:bg-surface-hover": props.canEdit,
                "cursor-default": !props.canEdit,
              }}
              title={localTitle()}
              onDblClick={() => props.canEdit && startEditing()}
            >
              {localTitle() || "Untitled Document"}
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
          }}
        />
      </Show>
    </div>
  );
}
