import { createMemo, For, type JSX, Show } from "solid-js";
import { useLocale, useTranslation } from "#composeables/useTranslation.ts";
import { spaceUrl } from "#utils/spaceAddress.ts";
import { memberCountLabel } from "#utils/utils.ts";
import { Button } from "./Button.tsx";
import { ContextMenu, ContextMenuSeparator } from "./ContextMenu.tsx";
import { ContextMenuItem } from "./ContextMenuItem.tsx";
import { Icon } from "./Icon.tsx";
import { SpaceLogo } from "./SpaceLogo.tsx";

export interface OverviewSpace {
  id: string;
  name: string;
  slug: string;
  description?: string;
  members?: number;
  role?: string;
  adminAccess?: boolean;
  color?: string;
  logoSvg?: string;
  pinned: boolean;
}

interface Props {
  spaces: OverviewSpace[];
  loading?: boolean;
  onTogglePin?: (spaceId: string) => void;
  onCreate?: () => void;
  onDelete?: (space: OverviewSpace) => void;
  onGainAccess?: (space: OverviewSpace) => void;
  onLeave?: (space: OverviewSpace) => void;
  canCreate?: boolean;
  /** Shown above the spaces. */
  children?: JSX.Element;
}

function runMenuAction(event: Event, action: () => void) {
  (event.target as Element | null)?.dispatchEvent(
    new CustomEvent("exit", { bubbles: true }),
  );
  action();
}

function SpaceCard(props: {
  space: OverviewSpace;
  onTogglePin?: (spaceId: string) => void;
  onDelete?: (space: OverviewSpace) => void;
  onGainAccess?: (space: OverviewSpace) => void;
  onLeave?: (space: OverviewSpace) => void;
}) {
  const t = useTranslation();
  const lang = useLocale();

  const canDelete = () => props.space.role === "owner";
  const canLeave = () => !canDelete() && !props.space.adminAccess;

  return (
    <div class="group relative flex flex-col rounded-card border border-line bg-surface-elevated transition-colors hover:border-line-strong">
      {}
      <div
        class="h-14 w-full rounded-t-card bg-accent"
        style={{ "background-color": props.space.color }}
      />

      {}
      <button
        type="button"
        onClick={() => props.onTogglePin?.(props.space.id)}
        class="absolute top-2 right-2 z-10 rounded-md p-1.5 backdrop-blur-sm transition-colors"
        classList={{
          "bg-white/90 text-neutral-900": props.space.pinned,
          "bg-black/20 text-white hover:bg-black/35": !props.space.pinned,
        }}
        title={props.space.pinned ? t("Unpin space") : t("Pin space")}
        aria-pressed={props.space.pinned}
      >
        <Icon name="pin-to-home" class="block h-4 w-4" />
      </button>

      {}
      <Show when={canDelete() || canLeave()}>
        <div class="absolute top-2 right-11 z-10">
          <ContextMenu
            trigger={
              <button
                type="button"
                slot="trigger"
                aria-label={t("Space actions")}
                title={t("Space actions")}
                class="rounded-md bg-black/20 p-1.5 text-white backdrop-blur-sm transition-colors hover:bg-black/35"
              >
                <Icon name="context-menu-more" class="block h-4 w-4" />
              </button>
            }
          >
            <Show when={canDelete()}>
              {}
              <Show when={props.space.adminAccess}>
                <ContextMenuItem
                  onClick={(event) =>
                    runMenuAction(event, () => props.onGainAccess?.(props.space))
                  }
                >
                  <Icon class="h-4 w-4 flex-none" name="unlock-element" />
                  <span>{t("Gain access")}</span>
                </ContextMenuItem>
                <ContextMenuSeparator />
              </Show>

              <ContextMenuItem
                onClick={(event) =>
                  runMenuAction(event, () => props.onDelete?.(props.space))
                }
              >
                <Icon class="h-4 w-4 flex-none text-red-600" name="delete-entry" />
                <span class="text-red-600">{t("Delete space")}</span>
              </ContextMenuItem>
            </Show>

            <Show when={canLeave()}>
              <ContextMenuItem
                onClick={(event) =>
                  runMenuAction(event, () => props.onLeave?.(props.space))
                }
              >
                <Icon class="h-4 w-4 flex-none text-red-600" name="sign-out" />
                <span class="text-red-600">{t("Leave space")}</span>
              </ContextMenuItem>
            </Show>
          </ContextMenu>
        </div>
      </Show>

      <div class="flex flex-1 flex-col px-3 pb-3">
        <div
          class="-mt-7 mb-2 flex h-14 w-14 flex-none items-center justify-center overflow-hidden rounded-card border-2 border-surface-elevated"
          classList={{ "bg-primary-500": !props.space.logoSvg }}
          style={
            props.space.logoSvg ? undefined : { "background-color": props.space.color }
          }
        >
          <SpaceLogo logoSvg={props.space.logoSvg} class="h-full w-full object-cover" />
        </div>

        {}
        <a
          href={spaceUrl(props.space.slug, "/")}
          class="truncate font-semibold text-ink text-ui leading-snug after:absolute after:inset-0"
        >
          {props.space.name}
        </a>

        <Show when={props.space.description}>
          <p class="mt-1.5 line-clamp-2 text-ink-muted text-ui-sm leading-snug">
            {props.space.description}
          </p>
        </Show>

        <p class="mt-auto flex items-center pt-2 text-ink-subtle text-ui-sm">
          <span>{memberCountLabel(props.space.members, lang)}</span>

          {}
          <Show when={props.space.adminAccess}>
            <span class="px-1">·</span>
            <Icon name="lock-element" class="h-3.5 w-3.5 flex-none" />
            <span
              class="pl-1"
              title={t(
                "You are not a member — visible because you administer this instance",
              )}
            >
              {t("Not a member")}
            </span>
          </Show>

          <Show when={!props.space.adminAccess && props.space.role}>
            {(role) => (
              <>
                <span class="px-1">·</span>
                <span class="capitalize">{role()}</span>
              </>
            )}
          </Show>
        </p>
      </div>
    </div>
  );
}

function SpaceGrid(props: {
  spaces: OverviewSpace[];
  onTogglePin?: (spaceId: string) => void;
  onDelete?: (space: OverviewSpace) => void;
  onGainAccess?: (space: OverviewSpace) => void;
  onLeave?: (space: OverviewSpace) => void;
}) {
  return (
    <div class="grid grid-cols-1 gap-2xs sm:grid-cols-2 xl:grid-cols-3">
      <For each={props.spaces}>
        {(space) => (
          <SpaceCard
            space={space}
            onTogglePin={props.onTogglePin}
            onDelete={props.onDelete}
            onGainAccess={props.onGainAccess}
            onLeave={props.onLeave}
          />
        )}
      </For>
    </div>
  );
}

export function SpacesOverview(props: Props) {
  const t = useTranslation();

  const pinned = createMemo(() => props.spaces.filter((space) => space.pinned));
  const unpinned = createMemo(() => props.spaces.filter((space) => !space.pinned));

  return (
    <div class="space-y-8 px-6 pt-8 pb-20 lg:px-10">
      <div class="flex items-center justify-between gap-3xs">
        <h1 class="font-semibold text-foreground text-size-title">{t("Spaces")}</h1>
        <Show when={props.canCreate}>
          <Button
            variant="secondary"
            icon="add"
            text={t("Create new Space")}
            onClick={() => props.onCreate?.()}
          />
        </Show>
      </div>

      {props.children}

      <Show when={props.loading}>
        <div class="grid grid-cols-1 gap-2xs sm:grid-cols-2 xl:grid-cols-3">
          <For each={[0, 1, 2, 3]}>
            {() => (
              <div class="overflow-hidden rounded-xl border border-neutral-400/25">
                <div class="h-14 w-full animate-pulse bg-skeleton-strong" />
                <div class="px-3xs pb-3xs">
                  <div class="-mt-7 mb-4xs h-14 w-14 animate-pulse rounded-xl border-2 border-background bg-skeleton-strong" />
                  <div class="h-4 w-32 animate-pulse rounded-sm bg-skeleton-strong" />
                  <div class="mt-4xs h-3 w-full animate-pulse rounded-sm bg-skeleton" />
                  <div class="mt-4xs h-3 w-20 animate-pulse rounded-sm bg-skeleton" />
                </div>
              </div>
            )}
          </For>
        </div>
      </Show>

      <Show when={!props.loading && props.spaces.length === 0}>
        <div class="rounded-lg border border-neutral-400/25 border-dashed p-l text-center">
          <p class="text-neutral-600">{t("You are not a member of any space yet.")}</p>
        </div>
      </Show>

      <Show when={pinned().length > 0}>
        <section class="space-y-3xs">
          <h2 class="font-medium text-neutral-600 text-size-small">{t("Pinned")}</h2>
          <SpaceGrid
            spaces={pinned()}
            onTogglePin={props.onTogglePin}
            onDelete={props.onDelete}
            onGainAccess={props.onGainAccess}
            onLeave={props.onLeave}
          />
        </section>
      </Show>

      <Show when={unpinned().length > 0}>
        <section class="space-y-3xs">
          <Show when={pinned().length > 0}>
            <h2 class="font-medium text-neutral-600 text-size-small">
              {t("All spaces")}
            </h2>
          </Show>
          <SpaceGrid
            spaces={unpinned()}
            onTogglePin={props.onTogglePin}
            onDelete={props.onDelete}
            onGainAccess={props.onGainAccess}
            onLeave={props.onLeave}
          />
        </section>
      </Show>
    </div>
  );
}
