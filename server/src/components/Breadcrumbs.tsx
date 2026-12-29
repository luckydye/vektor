import { children, createEffect, For, type JSX, Show } from "solid-js";
import { useSpace } from "#composeables/useSpace.ts";
import { spacePath } from "#utils/spaceAddress.ts";
import { CategoryBadge } from "./CategoryBadge.tsx";
import { TitleEditor } from "./TitleEditor.tsx";

interface BreadcrumbItem {
  id: string;
  slug: string;
  title: string;
}

interface Category {
  id: string;
  name: string;
  slug: string;
  color?: string;
  icon?: string;
}

interface Props {
  category?: Category | null;
  categorySlot?: JSX.Element;
  parents?: BreadcrumbItem[];
  currentTitle: string;
  documentId?: string;
  documentType?: string | null;
  documentUrl?: string;
  spaceId?: string;
  canEdit?: boolean;
  class?: string;
}

export function Breadcrumbs(props: Props) {
  const { currentSpace } = useSpace();
  const parents = () => props.parents ?? [];
  const categorySlot = children(() => props.categorySlot);
  const showBreadcrumbs = () => categorySlot() || props.category || parents().length > 0;

  let olRef: HTMLOListElement | undefined;

  const currentTitle = () => (
    <TitleEditor
      variant="breadcrumb"
      title={props.currentTitle}
      documentId={props.documentId}
      spaceId={props.spaceId}
      canEdit={props.canEdit}
    />
  );

  createEffect(() => {
    void props.category;
    void parents();
    void props.currentTitle;
    if (olRef) olRef.scrollLeft = olRef.scrollWidth;
  });

  return (
    <Show when={showBreadcrumbs()}>
      <nav
        aria-label="Breadcrumb"
        class={`breadcrumbs flex min-w-0 items-center text-ink-muted text-ui ${props.class ?? ""}`}
      >
        {}
        <Show when={categorySlot()}>
          <div class="pointer-events-auto flex shrink-0 items-center">
            {categorySlot()}
            <span class="px-1 text-ink-subtle" aria-hidden="true">
              &rsaquo;
            </span>
          </div>
        </Show>
        <ol
          ref={olRef}
          class="pointer-events-auto flex items-center overflow-x-auto whitespace-nowrap [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        >
          <Show when={!categorySlot() && props.category}>
            {(category) => (
              <li class="flex shrink-0 items-center">
                {/* biome-ignore lint/a11y/useValidAnchor: href is computed. */}
                <a
                  href={spacePath(currentSpace()?.slug, `/?category=${category().slug}`)}
                  class="inline-flex h-7 items-center gap-1.5 rounded-md px-2 transition-colors hover:bg-surface-hover hover:text-ink"
                >
                  <CategoryBadge category={category()} class="h-4 w-4" />
                  <span>{category().name}</span>
                </a>
                <span class="px-1 text-ink-subtle" aria-hidden="true">
                  &rsaquo;
                </span>
              </li>
            )}
          </Show>

          <For each={parents()}>
            {(parent) => (
              <li class="flex shrink-0 items-center">
                {/* biome-ignore lint/a11y/useValidAnchor: href is computed. */}
                <a
                  href={spacePath(currentSpace()?.slug, `/doc/${parent.slug}`)}
                  class="flex h-7 max-w-[200px] items-center truncate rounded-md px-2 transition-colors hover:bg-surface-hover hover:text-ink"
                  title={parent.title}
                >
                  {parent.title}
                </a>
                <span class="px-1 text-ink-subtle" aria-hidden="true">
                  &rsaquo;
                </span>
              </li>
            )}
          </For>

          <li class="flex shrink-0 items-center">
            <Show
              when={props.documentId && props.documentUrl ? props.documentUrl : undefined}
              fallback={currentTitle()}
            >
              {(url) => (
                <page-target
                  class="block rounded-sm [&[data-drag-over]]:bg-surface-hover [&[data-dragging]]:opacity-50"
                  attr:data-document-id={props.documentId}
                  attr:data-document-type={props.documentType ?? undefined}
                  attr:data-space-id={props.spaceId}
                  attr:data-document-url={url()}
                >
                  {currentTitle()}
                </page-target>
              )}
            </Show>
          </li>
        </ol>
      </nav>
    </Show>
  );
}
