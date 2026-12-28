import { createMemo, For, Show } from "solid-js";
import type { ChatSession } from "#api/client.ts";
import { BotAvatar } from "#components/AIChatMessages.tsx";
import { Icon } from "#components/Icon.tsx";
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
        <h2 class="text-ink-subtle text-ui-lg">{t("Bots")}</h2>
        <div class="divide-y divide-line overflow-hidden rounded-card border border-line bg-surface">
          <For each={visibleChannels()}>
            {(channel) => {
              const unread = () => channel.unreadCount ?? 0;
              const preview = () => previewText(channel.lastMessagePreview);
              const timestamp = () => channel.lastMessageAt ?? channel.updatedAt;
              return (
                <a
                  href={spacePath(props.spaceSlug, `/bots/${channel.id}`)}
                  class="flex min-w-0 items-center gap-3 px-3 py-2.5 transition-colors hover:bg-surface-hover active:bg-surface-active"
                >
                  <div class="relative shrink-0">
                    <BotAvatar
                      avatar={channel.avatar}
                      class="h-8 w-8 rounded-full text-size-normal"
                    />
                    <Show when={channel.running}>
                      <span
                        class="absolute -right-0.5 -bottom-0.5 h-2.5 w-2.5 animate-pulse rounded-full bg-accent ring-2 ring-surface"
                        title={t("Replying…")}
                      />
                    </Show>
                  </div>
                  <div class="min-w-0 flex-1">
                    <div class="flex min-w-0 items-center gap-2">
                      <span
                        class={
                          unread() > 0
                            ? "truncate font-semibold text-ink text-ui"
                            : "truncate font-medium text-ink-muted text-ui"
                        }
                      >
                        {channel.title}
                      </span>
                      <Show when={unread() > 0}>
                        <span
                          class="shrink-0 rounded-pill bg-accent px-1.5 py-px font-medium text-ink-on-accent text-ui-xs"
                          title={t("New messages")}
                        >
                          {unreadLabel(unread())}
                        </span>
                      </Show>
                      <Show when={timestamp() > 0}>
                        <span class="ml-auto shrink-0 text-ink-subtle text-ui-xs">
                          {formatRelativeTime(timestamp(), lang, {
                            style: "narrow",
                            maxDays: 7,
                          })}
                        </span>
                      </Show>
                    </div>
                    <div
                      class={
                        unread() > 0
                          ? "truncate text-ink-muted text-ui-xs"
                          : "truncate text-ink-subtle text-ui-xs"
                      }
                    >
                      {channel.running
                        ? t("Replying…")
                        : preview()
                          ? currentUserId() &&
                            channel.lastMessageAuthorId === currentUserId()
                            ? `${t("You")}: ${preview()}`
                            : preview()
                          : t("No messages yet")}
                    </div>
                  </div>
                  <Icon
                    class="h-4 w-4 shrink-0 text-ink-subtle"
                    name="chevron-right-thin"
                  />
                </a>
              );
            }}
          </For>
        </div>
      </section>
    </Show>
  );
}
