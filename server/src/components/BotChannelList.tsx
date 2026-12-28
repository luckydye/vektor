import { For, Show } from "solid-js";
import type { ChatSession } from "#api/client.ts";
import { cn } from "#utils/cn.ts";
import { BotAvatar } from "./AIChatMessages.tsx";
import { Icon } from "./Icon.tsx";
import { MenuLink } from "./MenuLink.tsx";
import { SectionLabel } from "./SectionLabel.tsx";

interface Props {
  channels: ChatSession[];
  activeId: string | null;
  hrefOf: (channelId: string) => string;
  canCreate: boolean;
  onCreate: () => void;
}

const rowClass =
  "button-with-icon flex min-h-[var(--sidebar-row-height,32px)] w-[var(--sidebar-row-width,100%)] mx-auto max-md:w-full max-md:min-h-11 cursor-pointer items-center gap-2 overflow-hidden whitespace-nowrap rounded-control text-left font-normal text-ui text-ink-muted transition-colors [&_.svg-icon]:h-[var(--sidebar-icon-size,1rem)] [&_.svg-icon]:w-[var(--sidebar-icon-size,1rem)] sidebar-bot-row-pad";

export function BotChannelList(props: Props) {
  const channels = () => props.channels.filter((channel) => !channel.archived);
  return (
    <Show when={channels().length > 0 || props.canCreate}>
      <div class="flex flex-none flex-col gap-0.5 px-2 max-md:px-4">
        <SectionLabel text="Bots" />
        <div class="sidebar-card flex flex-col gap-0.5">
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
                  <div class="flex min-w-0 flex-1 items-center gap-2.5 text-ui">
                    <BotAvatar
                      avatar={channel.avatar}
                      class="sidebar-bot-emoji-size h-[var(--sidebar-bot-avatar-size,1.35em)] w-[var(--sidebar-bot-avatar-size,1.35em)] rounded-full"
                    />
                    <span class="sidebar-label-fade min-w-0 flex-1 truncate">
                      {channel.title}
                    </span>
                    <Show when={channel.visibility === "space"}>
                      <span
                        class="inline-flex @max-rail:hidden shrink-0 items-center text-ink-subtle"
                        title="Shared with everyone in this space"
                      >
                        <Icon name="users" class="!h-3.5 !w-3.5" />
                      </span>
                    </Show>
                    <Show when={channel.managedBy}>
                      <span
                        class="ml-1.5 @max-rail:hidden shrink-0 rounded-pill bg-surface-sunken px-1.5 py-0.5 font-medium text-ink-subtle text-ui-xs"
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
            <MenuLink icon="add" text="Create bot" onClick={() => props.onCreate()} />
          </Show>
        </div>
      </div>
    </Show>
  );
}
