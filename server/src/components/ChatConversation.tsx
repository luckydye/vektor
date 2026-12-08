import { createMemo, createSignal, For, Show } from "solid-js";
import type { ChatDocumentRef } from "#api/client.ts";
import type { ChatAuthor } from "#composeables/useBotChannels.ts";
import type { ChatSessionHandle } from "#composeables/useChatSession.ts";
import { confirmDialog } from "#composeables/useDialogs.ts";
import { usePersistedState } from "#composeables/usePersistedState.ts";
import { useSpace } from "#composeables/useSpace.ts";
import { useToast } from "#composeables/useToast.ts";
import { spacePath } from "#utils/utils.ts";
import {
  AIChatMessages,
  formatCollapsedToolInput,
  type RoleProposals,
  toolLabel,
} from "./AIChatMessages.tsx";
import { ChatComposer } from "./ChatComposer.tsx";
import { Icon } from "./Icon.tsx";
import { RemoteScreen } from "./RemoteScreen.tsx";
import "#editor/css/mentions.css";

interface Props {
  chat: ChatSessionHandle;
  class?: string;
  placeholder: string;
  emptyTitle: string;
  emptyHint: string;
  readonlyReason?: string;
  bot?: { name: string; avatar: string | null };
  authorOf?: (authorId: string) => ChatAuthor | undefined;
  threadOf?: (seq: number) => { messageCount?: number } | undefined;
  onOpenThread?: (seq: number) => void;
  onOpenDocument?: (document: ChatDocumentRef) => void;
  typing?: string;
  roleProposals?: RoleProposals;
}

type PinnedScreen = {
  key: string;
  screen: NonNullable<ChatSessionHandle["messages"][number]["screen"]>;
  task: string;
};

export function ChatConversation(props: Props) {
  const chat = () => props.chat;
  const { currentSpace } = useSpace();
  const toast = useToast();
  const documentHref = (document: ChatDocumentRef) =>
    spacePath(currentSpace()?.slug, `/doc/${document.slug ?? document.id}`);

  async function revert(seq: number) {
    const confirmed = await confirmDialog(
      "Remove this message and everything after it? Its text goes back into the composer to edit. Changes the bot already made to documents stay.",
      { tone: "danger", confirmLabel: "Edit from here" },
    );
    if (!confirmed) return;
    try {
      await chat().revertTo(seq);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to rewind the chat");
    }
  }
  const screensHidden = usePersistedState({
    key: () => {
      const sessionId = chat().sessionId();
      return sessionId ? `chat-screens-hidden:${sessionId}` : null;
    },
    fallback: false,
  });
  const screens = createMemo(() => {
    const bySession = new Map<string, PinnedScreen>();
    for (const message of chat().messages) {
      if (message.role === "screen" && message.screen) {
        bySession.set(message.screen.sessionId, {
          key: `${message.screen.sessionId}:${message.timestamp}`,
          screen: message.screen,
          task: message.content,
        });
      }
    }
    return bySession;
  });
  const screenKeys = createMemo(
    () => [...screens().values()].map((entry) => entry.key),
    [],
    {
      equals: (a, b) => a.length === b.length && a.every((id, i) => id === b[i]),
    },
  );
  const screensByKey = createMemo(
    () => new Map([...screens().values()].map((entry) => [entry.key, entry])),
  );
  const screenGrid = createMemo(() => {
    const count = screenKeys().length;
    const columns = count <= 1 ? 1 : count <= 4 ? 2 : count <= 9 ? 3 : 4;
    return { columns, rows: Math.ceil(count / columns) };
  });
  const [screenHeight, setScreenHeight] = createSignal(320);
  const runningTool = createMemo(() => {
    if (!chat().isGenerating()) return null;
    const last = chat().messages.at(-1);
    return last?.role === "tool" && last.toolPhase === "call" ? last : null;
  });

  function resizeScreen(event: PointerEvent) {
    const handle = event.currentTarget as HTMLElement;
    handle.setPointerCapture(event.pointerId);
    const startY = event.clientY;
    const startHeight = screenHeight();
    const move = (moved: PointerEvent) =>
      setScreenHeight(
        Math.min(
          window.innerHeight * 0.8,
          Math.max(120, startHeight + moved.clientY - startY),
        ),
      );
    const stop = () => {
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", stop);
      handle.removeEventListener("pointercancel", stop);
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", stop);
    handle.addEventListener("pointercancel", stop);
  }

  return (
    <div class={`flex h-full min-h-0 flex-col bg-neutral-10 ${props.class ?? ""}`}>
      <Show when={screenKeys().length}>
        <div class="shrink-0 px-3 pt-3">
          <Show
            when={screensHidden.value()}
            fallback={
              <>
                <div
                  class="relative rounded-xl bg-[#111111] p-2 shadow-sm"
                  style={{ height: `${screenHeight()}px` }}
                >
                  <button
                    type="button"
                    class="absolute top-3 right-3 z-10 flex h-7 w-7 items-center justify-center rounded-md bg-black/50 text-white/70 backdrop-blur transition-colors hover:bg-black/70 hover:text-white"
                    title="Hide screens"
                    aria-label="Hide screens"
                    onClick={() => screensHidden.commit(true)}
                  >
                    <Icon class="h-4 w-4" name="chevron-down" />
                  </button>
                  <div
                    class="grid h-full gap-2"
                    style={{
                      "grid-template-columns": `repeat(${screenGrid().columns}, minmax(0, 1fr))`,
                      "grid-template-rows": `repeat(${screenGrid().rows}, minmax(0, 1fr))`,
                    }}
                  >
                    {}
                    <For each={screenKeys()}>
                      {(key) => {
                        const entry = () => screensByKey().get(key);
                        return (
                          <Show when={entry()}>
                            {(pinned) => (
                              <RemoteScreen
                                screen={pinned().screen}
                                task={pinned().task}
                              />
                            )}
                          </Show>
                        );
                      }}
                    </For>
                  </div>
                </div>
                {/* biome-ignore lint/a11y/useSemanticElements: a drag handle, not a content separator */}
                <div
                  role="separator"
                  aria-orientation="horizontal"
                  aria-label="Resize screen"
                  class="group flex h-3 cursor-row-resize touch-none items-center justify-center"
                  onPointerDown={resizeScreen}
                >
                  <div class="h-1 w-10 rounded-full bg-neutral-200 transition-colors group-hover:bg-neutral-400" />
                </div>
              </>
            }
          >
            <button
              type="button"
              class="flex w-full items-center gap-2 rounded-lg bg-[#111111] px-3 py-2 text-left text-size-small text-white/70 transition-colors hover:bg-[#1d1d1d] hover:text-white"
              onClick={() => screensHidden.commit(false)}
            >
              <Icon class="h-3.5 w-3.5" name="chevron-right-small" />
              Show{" "}
              {screenKeys().length === 1 ? "screen" : `${screenKeys().length} screens`}
            </button>
          </Show>
        </div>
      </Show>

      <AIChatMessages
        ref={chat().setMessagesRef}
        messages={chat().messages}
        isGenerating={chat().isGenerating()}
        loading={chat().isLoading()}
        error={chat().loadError()}
        onRetry={() =>
          void chat()
            .reload()
            .catch(() => undefined)
        }
        sessionStartedAt={null}
        emptyTitle={props.emptyTitle}
        emptyHint={props.emptyHint}
        bot={props.bot}
        authorOf={props.authorOf}
        threadOf={props.threadOf}
        onOpenThread={props.onOpenThread}
        documentHref={documentHref}
        onOpenDocument={props.onOpenDocument}
        canRevert={props.readonlyReason ? undefined : chat().canRevert}
        onRevert={(seq) => void revert(seq)}
        onLoadOlder={chat().hasMore() ? chat().loadOlder : undefined}
        roleProposals={props.roleProposals}
      />

      <div
        class="mx-auto w-full max-w-[56rem] shrink-0 px-4"
        style={{ "padding-bottom": "calc(1rem + env(safe-area-inset-bottom))" }}
      >
        <ChatComposer
          ref={chat().setComposerEl}
          placeholder={props.placeholder}
          readonly={Boolean(props.readonlyReason)}
          readonlyText={props.readonlyReason}
          generating={chat().isGenerating()}
          persistKey={chat().draftKey() ?? undefined}
          spaceId={chat().currentSpaceId() ?? undefined}
          mode={props.bot ? "bot" : "channel"}
          onSubmit={(payload) => void chat().sendMessage(payload)}
          onStop={chat().cancelGeneration}
        />
        <div class="flex h-6 items-center gap-1.5 overflow-hidden text-neutral-500 text-size-extra-small">
          <Show
            when={runningTool()}
            fallback={
              <Show when={props.typing}>
                <span class="flex items-center gap-0.5 [&>.typing-dot]:h-1 [&>.typing-dot]:w-1">
                  <span class="typing-dot" />
                  <span class="typing-dot" style={{ "animation-delay": "160ms" }} />
                  <span class="typing-dot" style={{ "animation-delay": "320ms" }} />
                </span>
                <span>
                  <span class="font-semibold">{props.typing}</span> is answering…
                </span>
              </Show>
            }
          >
            {(tool) => (
              <>
                <Icon
                  class="h-3 w-3 shrink-0 animate-spin text-neutral-400"
                  name="spinner"
                />
                <span class="shrink-0 font-medium">{toolLabel(tool().toolName)}</span>
                <span
                  class="min-w-0 truncate font-mono"
                  title={formatCollapsedToolInput(tool(), chat().messages)}
                >
                  {formatCollapsedToolInput(tool(), chat().messages)}
                </span>
              </>
            )}
          </Show>
        </div>
      </div>
    </div>
  );
}
