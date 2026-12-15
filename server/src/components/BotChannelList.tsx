import { For, Show } from "solid-js";
import { cn } from "#utils/cn.ts";
import type { ChatSession } from "#api/client.ts";
import { BotAvatar } from "./AIChatMessages.tsx";
import { Icon } from "./Icon.tsx";
import { SectionLabel } from "./SectionLabel.tsx";

interface Props {
  channels: ChatSession[];
  activeId: string | null;
  hrefOf: (channelId: string) => string;
  canCreate: boolean;
  onCreate: () => void;
}

const rowClass =
  "button-with-icon flex min-h-[32px] w-full cursor-pointer items-center overflow-hidden whitespace-nowrap rounded-control px-2 font-normal text-ui text-ink-muted transition-colors max-md:min-h-11 @max-rail:mx-auto @max-rail:w-11 @max-rail:min-h-11 @max-rail:justify-center @max-rail:px-0 @max-rail:[&_.svg-icon]:h-6 @max-rail:[&_.svg-icon]:w-6";

export function BotChannelList(props: Props) {
  const channels = () => props.channels.filter((channel) => !channel.archived);
  return (
    <Show when={channels().length > 0 || props.canCreate}>
      <div class="flex flex-none flex-col gap-0.5 px-2">
        <SectionLabel text="Bots" />
        <For each={channels()}>
          {(channel) => {
            const manager = () =>
              props.channels.find((candidate) => candidate.id === channel.managedBy);
            return (
              <a
                href={props.hrefOf(channel.id)}
                data-tooltip={channel.title}
                data-tooltip-pos="right"
                class={cn(
                  rowClass,
                  props.activeId === channel.id
                    ? "bg-surface-selected text-ink"
                    : "hover:bg-surface-hover hover:text-ink active:bg-surface-active",
                )}
              >
                {}
                <div class="flex min-w-0 flex-1 items-center text-ui @max-rail:flex-none">
                  <BotAvatar
                    avatar={channel.avatar}
                    class="h-[1.35em] w-[1.35em] rounded-full text-ui-sm @max-rail:h-8 @max-rail:w-8 @max-rail:text-[18px]"
                  />
                  <span class="@max-rail:hidden ml-2.5 min-w-0 flex-1 truncate">
                    {channel.title}
                  </span>
                  <Show when={channel.managedBy}>
                    <span
                      class="@max-rail:hidden ml-1.5 shrink-0 rounded-pill bg-surface-sunken px-1.5 py-0.5 font-medium text-ink-subtle text-ui-xs"
                      title={`Managed by ${manager()?.title ?? "another bot"}`}
                    >
                      Managed
                    </span>
                  </Show>
                </div>
                <Show when={channel.running}>
                  <span
                    class="@max-rail:hidden h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-accent"
                    title="Answering"
                  />
                </Show>
              </a>
            );
          }}
        </For>
        {}
        <Show when={props.canCreate && channels().length === 0}>
          <button
            type="button"
            data-tooltip="Create bot"
            data-tooltip-pos="right"
            class={`${rowClass} hover:bg-surface-hover hover:text-ink active:bg-surface-active`}
            onClick={() => props.onCreate()}
          >
            <Icon name="add" />
            <span class="@max-rail:hidden">Create bot</span>
          </button>
        </Show>
      </div>
    </Show>
  );
}
