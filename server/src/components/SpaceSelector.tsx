import { Index, Show } from "solid-js";
import { memberCountLabel } from "#utils/utils.ts";
import { Icon } from "./Icon.tsx";
import { SpaceLogo } from "./SpaceLogo.tsx";
import "@atrium-ui/elements/popover";
import { useLocale, useTranslation } from "#composeables/useTranslation.ts";

interface SelectorSpace {
  id: string;
  name: string;
  /** Omitted where a space has only its one local user. */
  members?: number;
  color?: string;
  logoSvg?: string;
  pinned?: boolean;
}

interface SelectorHost {
  url: string;
  /** Host name (and port), e.g. `vektor.example.com`. */
  label: string;
  /** Runs inside the desktop app, on this computer. */
  local: boolean;
  current: boolean;
}

interface Props {
  spaces?: SelectorSpace[];
  /** The servers the Android or desktop app can switch between; omitted elsewhere. */
  hosts?: SelectorHost[];
  onSelectHost?: (url: string) => void;
  onAddHost?: () => void;
  current?: SelectorSpace | null;
  allSpacesHref?: string;
  /** Settings of the current space; omitted without access to them. */
  settingsHref?: string;
  canCreateSpaces?: boolean;
  canLeave?: boolean;
  loading?: boolean;
  onSelect?: (space: SelectorSpace) => void;
  onCreate?: () => void;
  onLeave?: () => void;
  variant?: "sidebar" | "dock" | "sheet";
}

function dismissPopover(target: EventTarget | null) {
  (target as Element | null)?.dispatchEvent(new CustomEvent("exit", { bubbles: true }));
}

export function SpaceSelector(props: Props) {
  const t = useTranslation();
  const lang = useLocale();
  const isDock = () => props.variant === "dock";
  const isSheet = () => props.variant === "sheet";

  const spacesList = () => (
    <div class={isSheet() ? "flex flex-col gap-0.5" : "flex flex-col gap-0.5 p-1.5"}>
      <Index each={props.spaces}>
        {(space) => (
          <button
            type="button"
            onClick={(event) => {
              props.onSelect?.(space());
              dismissPopover(event.target);
            }}
            class="menu-item"
            classList={{
              "menu-item-selected": space().id === props.current?.id,
            }}
          >
            <div
              class="flex h-6 w-6 items-center justify-center overflow-hidden rounded-sm"
              classList={{ "bg-primary-500": !space().logoSvg }}
              style={
                space().logoSvg
                  ? undefined
                  : { "background-color": space().color || "#6366f1" }
              }
            >
              <SpaceLogo
                logoSvg={space().logoSvg}
                class="block object-contain"
                fallbackClass="text-white [&>svg]:w-4 [&>svg]:h-4 [&>svg]:object-contain"
              />
            </div>
            <div class="min-w-0 flex-1">
              <div class="truncate font-medium text-ink text-ui">{space().name}</div>
            </div>
            <Show when={space().pinned}>
              <Icon name="pin-to-home" class="h-3.5 w-3.5 flex-none text-ink-subtle" />
            </Show>
          </button>
        )}
      </Index>

      <div class="mt-1 flex flex-col gap-0.5 border-line border-t pt-1">
        <Show when={props.settingsHref}>
          {(href) => (
            <a
              href={href()}
              class="menu-item"
              onClick={(event) => dismissPopover(event.currentTarget)}
            >
              <Icon name="settings" />
              <span class="font-medium text-ui leading-none">{t("Space Settings")}</span>
            </a>
          )}
        </Show>

        <Show when={props.allSpacesHref}>
          {(href) => (
            <a href={href()} class="menu-item">
              <Icon name="grid-grid" />
              <span class="font-medium text-ui leading-none">{t("All spaces")}</span>
            </a>
          )}
        </Show>

        <Show when={props.canCreateSpaces}>
          <button
            type="button"
            onClick={(event) => {
              props.onCreate?.();
              dismissPopover(event.target);
            }}
            class="menu-item"
          >
            <Icon name="add" />
            <span class="font-medium text-ui leading-none">{t("Create new Space")}</span>
          </button>
        </Show>

        <Show when={props.canLeave}>
          <button
            type="button"
            onClick={(event) => {
              dismissPopover(event.target);
              props.onLeave?.();
            }}
            class="menu-item menu-item-danger"
          >
            <Icon name="sign-out" />
            <span class="font-medium text-ui leading-none">{t("Leave space")}</span>
          </button>
        </Show>
      </div>

      <Show when={props.hosts}>
        {(hosts) => (
          <div class="mt-1 flex flex-col gap-0.5 border-line border-t pt-1">
            <div class="px-2 pt-1 pb-0.5 font-medium text-ink-subtle text-ui-sm">
              {t("Hosts")}
            </div>
            <Index each={hosts()}>
              {(host) => (
                <button
                  type="button"
                  onClick={(event) => {
                    dismissPopover(event.target);
                    if (!host().current) props.onSelectHost?.(host().url);
                  }}
                  class="menu-item"
                  classList={{ "menu-item-selected": host().current }}
                >
                  <Icon name={host().local ? "presentation" : "link"} />
                  <span class="min-w-0 flex-1 truncate font-medium text-ui leading-none">
                    {host().label}
                  </span>
                </button>
              )}
            </Index>
            <button
              type="button"
              onClick={(event) => {
                dismissPopover(event.target);
                props.onAddHost?.();
              }}
              class="menu-item"
            >
              <Icon name="add" />
              <span class="font-medium text-ui leading-none">{t("Add host…")}</span>
            </button>
          </div>
        )}
      </Show>
    </div>
  );

  if (isSheet()) {
    return (
      <Show
        when={!props.loading}
        fallback={
          <div class="flex flex-col gap-1 px-2 py-1">
            <Index each={[0, 1]}>
              {() => (
                <div class="flex items-center gap-2 py-2">
                  <div class="h-6 w-6 shrink-0 animate-pulse rounded bg-skeleton-strong" />
                  <div class="h-4 w-28 animate-pulse rounded bg-skeleton" />
                </div>
              )}
            </Index>
          </div>
        }
      >
        {spacesList()}
      </Show>
    );
  }

  return (
    <div class={isDock() ? "flex" : "flex w-full gap-4"}>
      <Show
        when={!props.loading}
        fallback={
          isDock() ? (
            <div class="flex h-11 w-11 items-center justify-center">
              <div class="h-7 w-7 animate-pulse rounded-control bg-skeleton-strong" />
            </div>
          ) : (
            <div class="flex w-full items-start gap-3xs px-4xs py-4xs">
              <div class="aspect-square w-[2.375rem] flex-none animate-pulse rounded-md bg-skeleton-strong" />
              <div class="flex flex-1 flex-col gap-1">
                <div class="h-4 w-25 animate-pulse rounded-sm bg-skeleton-strong" />
                <div class="h-3 w-16 animate-pulse rounded-sm bg-skeleton" />
              </div>
            </div>
          )
        }
      >
        <a-popover-trigger
          class={
            isDock()
              ? "group relative z-10 block"
              : "group relative z-10 block w-full overflow-hidden"
          }
        >
          <button
            type="button"
            slot="trigger"
            class={
              isDock()
                ? "flex h-11 w-11 items-center justify-center rounded-full transition-colors hover:bg-surface-hover active:bg-surface-active"
                : "w-full"
            }
            attr:aria-label={t("Select Space")}
          >
            <Show
              when={isDock()}
              fallback={
                <div class="sidebar-space-selector-pad flex items-center gap-3xs rounded-control py-1.5 transition-colors hover:bg-surface-hover group-[[opened]]:bg-surface-selected">
                  <div class="sidebar-expanded-gap flex w-full cursor-pointer">
                    <div
                      class="flex aspect-square w-10 flex-none items-center justify-center overflow-hidden rounded-control"
                      classList={{ "bg-primary-500": !props.current?.logoSvg }}
                      style={
                        props.current?.logoSvg
                          ? undefined
                          : { "background-color": props.current?.color }
                      }
                    >
                      <SpaceLogo
                        logoSvg={props.current?.logoSvg}
                        class="h-full w-full object-cover"
                      />
                    </div>

                    <div class="sidebar-expanded-label relative h-9 text-left">
                      <div class="left-0 flex h-full w-full flex-col justify-center">
                        <div class="overflow-hidden text-ellipsis whitespace-nowrap font-semibold text-ink text-ui leading-[1.35em]">
                          {props.current?.name || t("Select Space")}
                        </div>
                        <Show when={props.current?.members !== undefined}>
                          <div class="overflow-hidden text-ellipsis whitespace-nowrap text-ink-subtle text-ui-sm leading-[1.35em]">
                            {memberCountLabel(props.current?.members, lang)}
                          </div>
                        </Show>
                      </div>
                    </div>
                  </div>
                </div>
              }
            >
              <div
                class="flex h-7 w-7 items-center justify-center overflow-hidden rounded-control"
                classList={{ "bg-primary-500": !props.current?.logoSvg }}
                style={
                  props.current?.logoSvg
                    ? undefined
                    : { "background-color": props.current?.color }
                }
              >
                <SpaceLogo
                  logoSvg={props.current?.logoSvg}
                  class="h-full w-full object-cover"
                  fallbackClass="text-white [&>svg]:w-4 [&>svg]:h-4 [&>svg]:object-contain"
                />
              </div>
            </Show>
          </button>

          {}
          <a-popover class="group popover-sheet" placements="bottom-start">
            <div class="w-max min-w-(--trigger-width) py-1.5 max-md:w-full max-md:py-0">
              <div class="surface-menu max-h-[500px] origin-top scale-95 overflow-y-auto rounded-panel opacity-0 transition-[scale,opacity] duration-150 ease-out group-[[enabled]]:scale-100 group-[[enabled]]:opacity-100 max-md:w-full max-md:bg-surface max-md:shadow-none">
                {spacesList()}
              </div>
            </div>
          </a-popover>
        </a-popover-trigger>
      </Show>
    </div>
  );
}
