import {
  createComputed,
  createEffect,
  createMemo,
  createSignal,
  For,
  on,
  Show,
} from "solid-js";
import type { ChatDocumentRef } from "#api/client.ts";
import type { ChatAuthor } from "#composeables/useBotChannels.ts";
import type { ChatConnections } from "#composeables/useChatConnections.ts";
import type { ChatSessionHandle } from "#composeables/useChatSession.ts";
import { confirmDialog } from "#composeables/useDialogs.ts";
import { usePersistedState } from "#composeables/usePersistedState.ts";
import { usePullToReveal } from "#composeables/usePullToReveal.ts";
import { useSpace } from "#composeables/useSpace.ts";
import { useToast } from "#composeables/useToast.ts";
import { spacePath } from "#utils/spaceAddress.ts";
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
  /** Set to tuck the messages away and leave the composer centered below this title. */
  focusTitle?: string;
  onLeaveFocus?: () => void;
  /** Marks the way to the tucked away messages when some are new. */
  unread?: boolean;
  emptyTitle: string;
  emptyHint: string;
  readonlyReason?: string;
  bot?: { name: string; avatar: string | null };
  shared?: boolean;
  authorOf?: (authorId: string) => ChatAuthor | undefined;
  threadOf?: (seq: number) => { messageCount?: number } | undefined;
  onOpenThread?: (seq: number) => void;
  existingThreadsOnly?: boolean;
  onOpenAgentThread?: (threadId: string) => void;
  isThreadRunning?: (threadId: string) => boolean;
  onOpenDocument?: (document: ChatDocumentRef) => void;
  typing?: string;
  roleProposals?: RoleProposals;
  onDecideApproval?: (id: string, approved: boolean) => Promise<void>;
  connections?: ChatConnections;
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
  const endedInError = () => {
    const last = chat().messages.at(-1);
    return last?.role === "assistant" && Boolean(last.isError);
  };
  const generating = () =>
    !endedInError() && Boolean(chat().isGenerating() || props.typing);
  const status = createMemo(() => {
    if (!generating()) return undefined;
    const tool = runningTool();
    if (!tool) return "Thinking";
    const input = formatCollapsedToolInput(tool, chat().messages);
    return input ? `${toolLabel(tool.toolName)} ${input}` : toolLabel(tool.toolName);
  });

  const focused = createMemo(() => props.focusTitle !== undefined);
  let root: HTMLDivElement | undefined;
  let composerSlot: HTMLDivElement | undefined;
  const pull = usePullToReveal({
    element: () => root,
    enabled: () => focused() && chat().messages.length > 0,
    onReveal: () => props.onLeaveFocus?.(),
  });
  let composerTop = 0;
  // Computations run before the DOM updates, so this measures where the composer was.
  createComputed(
    on(
      focused,
      () => {
        composerTop = composerSlot?.getBoundingClientRect().top ?? 0;
      },
      { defer: true },
    ),
  );
  createEffect(
    on(
      focused,
      () => {
        if (!composerSlot) return;
        if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
        const offset = composerTop - composerSlot.getBoundingClientRect().top;
        const timing = { duration: 420, easing: "cubic-bezier(0.3, 1.25, 0.5, 1)" };
        if (Math.abs(offset) >= 1) {
          composerSlot.animate(
            [{ transform: `translateY(${offset}px)` }, { transform: "none" }],
            timing,
          );
        }
        // The title or the messages, whichever just took the other's place.
        composerSlot.previousElementSibling?.animate(
          [
            { opacity: 0, transform: `translateY(${focused() ? 40 : -64}px)` },
            { opacity: 1, transform: "none" },
          ],
          timing,
        );
      },
      { defer: true },
    ),
  );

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
    <div
      ref={root}
      class={`relative flex h-full min-h-0 flex-col overflow-clip bg-neutral-10 ${props.class ?? ""}`}
      style={{ "--pull": `${pull.offset()}px` }}
    >
      <Show when={focused()}>
        <div
          aria-hidden="true"
          class="pointer-events-none absolute inset-x-0 top-0 flex items-center justify-center gap-1.5 text-ink-muted text-ui-sm"
          style={{
            opacity: pull.progress(),
            translate: "0 calc(var(--pull) - 2.5rem)",
          }}
        >
          <Icon class="h-3.5 w-3.5 rotate-90" name="arrow-left" />
          Chat history
        </div>
      </Show>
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
                {/* biome-ignore lint/a11y/useFocusableInteractive: the handle only works by dragging */}
                <div
                  role="separator"
                  aria-orientation="horizontal"
                  aria-label="Resize screen"
                  aria-valuenow={Math.round(screenHeight())}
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

      <Show
        when={focused()}
        fallback={
          <AIChatMessages
            ref={chat().setMessagesRef}
            messages={chat().messages}
            isGenerating={chat().isGenerating()}
            status={status()}
            onStop={chat().cancelGeneration}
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
            shared={props.shared}
            authorOf={props.authorOf}
            threadOf={props.threadOf}
            onOpenThread={props.onOpenThread}
            existingThreadsOnly={props.existingThreadsOnly}
            onOpenAgentThread={props.onOpenAgentThread}
            isThreadRunning={props.isThreadRunning}
            documentHref={documentHref}
            onOpenDocument={props.onOpenDocument}
            canRevert={props.readonlyReason ? undefined : chat().canRevert}
            onRevert={(seq) => void revert(seq)}
            onLoadOlder={chat().hasMore() ? chat().loadOlder : undefined}
            roleProposals={props.roleProposals}
            onDecideApproval={props.onDecideApproval}
            connections={props.connections}
          />
        }
      >
        <div
          class="flex min-h-0 flex-1 translate-y-(--pull) flex-col items-center justify-end px-6 pb-7 text-center transition-[translate,opacity] motion-reduce:transition-none"
          classList={{
            "duration-100 ease-out": pull.progress() > 0,
            "duration-500 ease-[cubic-bezier(0.3,1.6,0.5,1)]": pull.progress() === 0,
          }}
          style={{ opacity: 1 - pull.progress() * 0.6 }}
        >
          <h1 class="text-balance font-medium text-ink text-title-sm">
            {props.focusTitle}
          </h1>
          <Show when={chat().messages.length === 0 && !chat().isLoading()}>
            <p class="mt-2 line-clamp-2 max-w-md text-ink-subtle text-ui">
              {props.emptyHint}
            </p>
          </Show>
        </div>
      </Show>

      <div
        ref={composerSlot}
        data-launcher={focused() ? "" : undefined}
        class="chat-composer-slot relative mx-auto w-full max-w-[48rem] shrink-0 px-4 pb-[calc(1.75rem+var(--safe-area-bottom))] max-md:not-data-launcher:pb-[var(--mobile-dock-space)]"
        classList={{
          // Only here: a translated slot would capture the phone's docked composer.
          "translate-y-(--pull) transition-[translate] motion-reduce:transition-none":
            focused(),
          "duration-100 ease-out": pull.progress() > 0,
          "duration-500 ease-[cubic-bezier(0.3,1.6,0.5,1)]":
            focused() && pull.progress() === 0,
        }}
      >
        <ChatComposer
          ref={chat().setComposerEl}
          placeholder={
            generating() ? "Add a follow-up or press Esc to stop…" : props.placeholder
          }
          readonly={Boolean(props.readonlyReason)}
          readonlyText={props.readonlyReason}
          generating={generating()}
          persistKey={chat().draftKey() ?? undefined}
          spaceId={chat().currentSpaceId() ?? undefined}
          referenceId={chat().sessionId() ?? undefined}
          mode={props.bot ? "bot" : "channel"}
          dictation
          expanded={focused()}
          onSubmit={(payload) => {
            props.onLeaveFocus?.();
            void chat().sendMessage(payload);
          }}
          onStop={chat().cancelGeneration}
        />
        <Show when={generating()}>
          <div class="absolute inset-x-0 bottom-1.5 text-center text-ink-subtle text-ui-xs max-md:hidden">
            Esc to cancel
          </div>
        </Show>
      </div>
      <Show when={focused()}>
        <div
          class="flex flex-[1.2] translate-y-(--pull) justify-center transition-[translate,opacity] motion-reduce:transition-none max-md:pb-[var(--mobile-dock-space)]"
          classList={{
            "duration-100 ease-out": pull.progress() > 0,
            "duration-500 ease-[cubic-bezier(0.3,1.6,0.5,1)]": pull.progress() === 0,
          }}
          style={{ opacity: 1 - pull.progress() }}
        >
          <Show when={chat().messages.length > 0}>
            <button
              type="button"
              class="flex h-8 pointer-coarse:h-11 cursor-pointer items-center gap-1.5 self-start rounded-full px-3 font-medium text-ink-subtle text-ui-sm transition-colors hover:bg-surface-hover hover:text-ink"
              onClick={() => props.onLeaveFocus?.()}
            >
              <Icon class="h-3.5 w-3.5 rotate-90" name="arrow-left" />
              View Chat History
              <Show when={props.unread}>
                <span class="h-1.5 w-1.5 rounded-full bg-accent" />
              </Show>
            </button>
          </Show>
        </div>
      </Show>
    </div>
  );
}
