import { createMemo, For, Show } from "solid-js";
import type { ChatSession } from "#api/client.ts";
import { BotAvatar } from "#components/AIChatMessages.tsx";
import { useBotChannels, useChatPeople } from "#composeables/useBotChannels.ts";
import { useLocale, useTranslation } from "#composeables/useTranslation.ts";
import { formatRelativeTime } from "#utils/dateFormat.ts";
import { mentionsToText } from "#utils/markdown.ts";
import { spacePath } from "#utils/spaceAddress.ts";

function previewText(content: string | null | undefined): string {
  if (!content) return "";
  const text = mentionsToText(content)
    .replace(/[#>*_`~]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return text.length > 120 ? `${text.slice(0, 119)}…` : text;
}

function unreadLabel(count: number): string {
  return count > 99 ? "99+" : String(count);
}

export function SpaceBotChats(props: { spaceSlug?: string }) {
  const t = useTranslation();
  const lang = useLocale();
  const channels = useBotChannels();
  const { currentUserId } = useChatPeople();

  const visibleChannels = createMemo<ChatSession[]>(() =>
    [...(channels() ?? [])]
      .filter((channel) => !channel.archived && !channel.parentSessionId)
      .sort((a, b) => {
        const unread = (b.unreadCount ?? 0) - (a.unreadCount ?? 0);
        if (unread !== 0) return unread;
        return (b.lastMessageAt ?? b.updatedAt) - (a.lastMessageAt ?? a.updatedAt);
      }),
  );

  return (
    <Show when={visibleChannels().length > 0}>
      <section class="flex flex-col gap-3">
        <div class="flex items-center gap-2">
          <h2 class="font-semibold text-ink text-ui-lg">{t("Bots")}</h2>
          <span class="rounded-pill border border-line bg-surface-sunken/70 px-2 py-px font-medium text-ink-muted text-ui-xs">
            {visibleChannels().length}
          </span>
        </div>
        <div class="-mx-2 flex gap-1.5 overflow-x-auto px-2 pb-1">
          <For each={visibleChannels()}>
            {(channel) => {
              const unread = () => channel.unreadCount ?? 0;
              const preview = () => previewText(channel.lastMessagePreview);
              const timestamp = () => channel.lastMessageAt ?? channel.updatedAt;
              const tooltip = () => {
                if (channel.running) return t("Replying…");
                const text = preview();
                if (!text) return channel.title;
                const authorPrefix =
                  currentUserId() && channel.lastMessageAuthorId === currentUserId()
                    ? `${t("You")}: `
                    : "";
                const time =
                  timestamp() > 0
                    ? ` · ${formatRelativeTime(timestamp(), lang, { style: "narrow", maxDays: 7 })}`
                    : "";
                return `${authorPrefix}${text}${time}`;
              };

              return (
                <a
                  href={spacePath(props.spaceSlug, `/bots/${channel.id}`)}
                  title={tooltip()}
                  class="group flex w-24 shrink-0 flex-col items-center gap-2 rounded-card px-2 py-2.5 text-center transition-colors hover:bg-surface-hover active:bg-surface-active"
                >
                  <div class="relative shrink-0">
                    <BotAvatar
                      avatar={channel.avatar}
                      class="h-12 w-12 rounded-full text-size-large shadow-e1 ring-1 ring-line-strong/70 transition-transform duration-150 group-hover:scale-105"
                    />
                    <Show when={unread() > 0}>
                      <span
                        class="absolute -top-0.5 -right-0.5 flex min-w-4.5 items-center justify-center rounded-pill bg-accent px-1 py-px font-semibold text-[10px] text-ink-on-accent ring-2 ring-surface"
                        title={t("New messages")}
                      >
                        {unreadLabel(unread())}
                      </span>
                    </Show>
                    <Show when={channel.running}>
                      <span
                        class="absolute -right-0.5 -bottom-0.5 h-3 w-3 animate-pulse rounded-full bg-accent ring-2 ring-surface"
                        title={t("Replying…")}
                      />
                    </Show>
                  </div>
                  <span
                    class={
                      unread() > 0
                        ? "w-full truncate font-semibold text-ink text-ui-xs"
                        : "w-full truncate font-medium text-ink-muted text-ui-xs group-hover:text-ink"
                    }
                  >
                    {channel.title}
                  </span>
                </a>
              );
            }}
          </For>
        </div>
      </section>
    </Show>
  );
}
