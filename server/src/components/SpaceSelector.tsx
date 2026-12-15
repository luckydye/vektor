import { Index, Show } from "solid-js";
import { memberCountLabel } from "#utils/utils.ts";
import { Icon } from "./Icon.tsx";
import { SpaceLogo } from "./SpaceLogo.tsx";
import "@atrium-ui/elements/popover";
import { useLocale, useTranslation } from "#composeables/useTranslation.ts";

interface SelectorSpace {
  id: string;
  name: string;
  members?: number;
  color?: string;
  logoSvg?: string;
  pinned?: boolean;
}

interface SelectorHost {
  url: string;
  /** Host name (and port), e.g. `vektor.example.com`. */
  label: string;
  current: boolean;
}

interface Props {
  spaces?: SelectorSpace[];
  /** The servers the Android app can switch between; omitted elsewhere. */
  hosts?: SelectorHost[];
  onSelectHost?: (url: string) => void;
  onAddHost?: () => void;
  current?: SelectorSpace | null;
  allSpacesHref?: string;
  canCreateSpaces?: boolean;
  canLeave?: boolean;
  loading?: boolean;
  onSelect?: (space: SelectorSpace) => void;
  onCreate?: () => void;
  onLeave?: () => void;
}

function dismissPopover(target: EventTarget | null) {
  (target as Element | null)?.dispatchEvent(new CustomEvent("exit", { bubbles: true }));
}

export function SpaceSelector(props: Props) {
  const t = useTranslation();
  const lang = useLocale();

  return (
    <div class="flex w-full gap-4">
      <Show
        when={!props.loading}
        fallback={
          <div class="flex w-full items-start gap-3xs px-4xs py-4xs">
            <div class="aspect-square w-[2.375rem] flex-none animate-pulse rounded-md bg-skeleton-strong" />
            <div class="flex flex-1 flex-col gap-1">
              <div class="h-4 w-25 animate-pulse rounded-sm bg-skeleton-strong" />
              <div class="h-3 w-16 animate-pulse rounded-sm bg-skeleton" />
            </div>
          </div>
        }
      >
        <a-popover-trigger class="group relative z-10 block w-full overflow-hidden">
          <button
            type="button"
            slot="trigger"
            class="w-full"
            attr:aria-label={t("Select Space")}
          >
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
                  <div class="left-0 h-full w-full">
                    <div class="overflow-hidden text-ellipsis whitespace-nowrap font-semibold text-ink text-ui leading-[1.35em]">
                      {props.current?.name || t("Select Space")}
                    </div>
                    <div class="overflow-hidden text-ellipsis whitespace-nowrap text-ink-subtle text-ui-sm leading-[1.35em]">
                      {memberCountLabel(props.current?.members, lang)}
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </button>

          {}
          <a-popover class="group popover-sheet" placements="bottom-start">
            <div class="w-max min-w-(--trigger-width) opacity-0 transition-opacity duration-100 group-[[enabled]]:opacity-100">
              <div class="max-h-[500px] origin-top scale-95 overflow-y-auto rounded-card border border-line bg-surface shadow-e3 transition-all duration-150 group-[[enabled]]:scale-100">
                <div class="flex flex-col gap-0.5 p-1.5">
                  <Index each={props.spaces}>
                    {(space) => (
                      <button
                        type="button"
                        onClick={(event) => {
                          props.onSelect?.(space());
                          dismissPopover(event.target);
                        }}
                        class="menu-item max-md:min-h-13"
                        classList={{
                          "menu-item-selected": space().id === props.current?.id,
                        }}
                      >
                        <div
                          class="flex h-6 w-6 items-center justify-center overflow-hidden rounded-sm max-md:h-8 max-md:w-8 max-md:rounded-md"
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
                          <div class="truncate font-medium text-ink text-ui max-md:text-ui-lg">
                            {space().name}
                          </div>
                        </div>
                        <Show when={space().pinned}>
                          <Icon
                            name="pin-to-home"
                            class="h-3.5 w-3.5 flex-none text-ink-subtle"
                          />
                        </Show>
                      </button>
                    )}
                  </Index>

                  <div class="mt-1 flex flex-col gap-0.5 border-line border-t pt-1">
                    <Show when={props.allSpacesHref}>
                      {(href) => (
                        <a
                          href={href()}
                          class="menu-item max-md:min-h-12"
                        >
                          <Icon name="grid-grid" />
                          <span class="font-medium text-ui leading-none max-md:text-ui-lg">
                            {t("All spaces")}
                          </span>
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
                        class="menu-item max-md:min-h-12"
                      >
                        <Icon name="add" />
                        <span class="font-medium text-ui leading-none max-md:text-ui-lg">
                          {t("Create new Space")}
                        </span>
                      </button>
                    </Show>

                    <Show when={props.canLeave}>
                      <button
                        type="button"
                        onClick={(event) => {
                          dismissPopover(event.target);
                          props.onLeave?.();
                        }}
                        class="menu-item menu-item-danger max-md:min-h-12"
                      >
                        <Icon name="sign-out" />
                        <span class="font-medium text-ui leading-none max-md:text-ui-lg">
                          {t("Leave space")}
                        </span>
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
                              class="menu-item max-md:min-h-12"
                              classList={{ "menu-item-selected": host().current }}
                            >
                              <Icon name="link" />
                              <span class="min-w-0 flex-1 truncate font-medium text-ui leading-none max-md:text-ui-lg">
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
                          class="menu-item max-md:min-h-12"
                        >
                          <Icon name="add" />
                          <span class="font-medium text-ui leading-none max-md:text-ui-lg">
                            {t("Add host…")}
                          </span>
                        </button>
                      </div>
                    )}
                  </Show>
                </div>
              </div>
            </div>
          </a-popover>
        </a-popover-trigger>
      </Show>
    </div>
  );
}
