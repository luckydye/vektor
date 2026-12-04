import { createMemo, For, Show } from "solid-js";
import { canEdit } from "#acl/permissions.ts";
import { BotAvatar } from "#components/AIChatMessages.tsx";
import { useBotActions, useBotChannels } from "#composeables/useBotChannels.ts";
import { confirmDialog } from "#composeables/useDialogs.ts";
import { useSpace } from "#composeables/useSpace.ts";
import { useToast } from "#composeables/useToast.ts";
import { Icon } from "./Icon.tsx";

/** The space's archived bots, with the way to restore or delete them. */
export function ArchivedBots() {
  const { currentSpace } = useSpace();
  const channels = useBotChannels();
  const actions = useBotActions();
  const mayEdit = () => canEdit(currentSpace()?.userRole);
  const archived = createMemo(() => (channels() ?? []).filter((bot) => bot.archived));

  async function restore(botId: string) {
    try {
      await actions.restore(botId);
    } catch (error) {
      useToast().error(error instanceof Error ? error.message : "Failed to restore bot");
    }
  }

  async function remove(botId: string, title: string) {
    if (
      !(await confirmDialog(
        `Delete ${title}? Its channel, threads and memory are deleted for everyone.`,
        { tone: "danger", confirmLabel: "Delete bot" },
      ))
    )
      return;
    try {
      await actions.remove(botId);
    } catch (error) {
      useToast().error(error instanceof Error ? error.message : "Failed to delete bot");
    }
  }

  return (
    <Show
      when={channels()}
      fallback={
        <div class="flex flex-col items-center gap-3 py-12">
          <Icon class="h-6 w-6 animate-spin text-neutral-300" name="spinner" />
          <p class="text-neutral-400 text-size-small">Loading archived bots…</p>
        </div>
      }
    >
      <Show
        when={archived().length > 0}
        fallback={<p class="py-4 text-neutral-500 text-size-small">No archived bots</p>}
      >
        <ul class="flex flex-col divide-y divide-neutral-100">
          <For each={archived()}>
            {(bot) => (
              <li class="flex items-center gap-3 py-2.5">
                <BotAvatar
                  avatar={bot.avatar}
                  class="h-7 w-7 shrink-0 rounded-full text-size-small"
                />
                <div class="min-w-0 flex-1">
                  <p class="truncate font-medium text-neutral-800 text-size-small">
                    {bot.title}
                  </p>
                  <p class="truncate text-neutral-500 text-size-extra-small">
                    {bot.rolePrompt ?? "General assistant"}
                  </p>
                </div>
                <Show when={mayEdit()}>
                  <button
                    type="button"
                    class="cursor-pointer rounded-md border border-neutral-200 px-2.5 py-1 font-medium text-neutral-700 text-size-small transition-colors hover:border-neutral-300 hover:bg-neutral-50"
                    onClick={() => void restore(bot.id)}
                  >
                    Restore
                  </button>
                  <button
                    type="button"
                    class="cursor-pointer rounded-md px-2.5 py-1 font-medium text-red-600 text-size-small transition-colors hover:bg-red-50"
                    onClick={() => void remove(bot.id, bot.title)}
                  >
                    Delete
                  </button>
                </Show>
              </li>
            )}
          </For>
        </ul>
      </Show>
    </Show>
  );
}
