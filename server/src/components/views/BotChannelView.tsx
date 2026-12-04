import { useNavigate, useParams, useSearchParams } from "@solidjs/router";
import { createEffect, createMemo, createSignal, on, Show, untrack } from "solid-js";
import { canEdit } from "#acl/permissions.ts";
import type { AIChatMessage, ChatDocumentRef, ChatSession } from "#api/client.ts";
import { BotAvatar, type RoleProposals } from "#components/AIChatMessages.tsx";
import { BotEditorDialog } from "#components/BotEditorDialog.tsx";
import { ChatConversation } from "#components/ChatConversation.tsx";
import { ContextMenu, ContextMenuSeparator } from "#components/ContextMenu.tsx";
import { ContextMenuItem } from "#components/ContextMenuItem.tsx";
import { DockedPanel } from "#components/DockedPanel.tsx";
import {
  DOCUMENT_PANEL,
  DOCUMENT_PANEL_DEFAULTS,
  DocumentPanel,
} from "#components/DocumentPanel.tsx";
import { Icon } from "#components/Icon.tsx";
import {
  useAgentRunnerAgents,
  useBotActions,
  useBotChannels,
  useChatPeople,
  useChatThreads,
} from "#composeables/useBotChannels.ts";
import {
  lastCommittedRepository,
  roleChanges,
  roleProposalStatus,
  useChatSession,
} from "#composeables/useChatSession.ts";
import { confirmDialog } from "#composeables/useDialogs.ts";
import { useDockedWindows } from "#composeables/useDockedWindows.ts";
import { useIsMobile } from "#composeables/useIsMobile.ts";
import { usePageTitle } from "#composeables/usePageTitle.ts";
import { useSpace } from "#composeables/useSpace.ts";
import { useVisualViewport } from "#composeables/useVisualViewport.ts";

/** Where a bot runs, and whether it can answer from there. */
function runsOn(channel: ChatSession): string {
  if (!channel.node) return "Runs on Vektor";
  const state = channel.nodeOnline === false ? " · offline" : "";
  return `Runs ${channel.nodeAgent} on ${channel.node}${state}`;
}

/** The docked window a channel's open thread shows in. */
const THREAD_PANEL = "bot-thread";
const THREAD_PANEL_DEFAULTS = { side: "right", width: 400 } as const;

/** Closes the menu an item was picked from. */
function closeMenu(event: Event) {
  (event.currentTarget as Element).dispatchEvent(
    new CustomEvent("exit", { bubbles: true }),
  );
}

/** A bot's channel: its timeline and composer, and a thread beside it. */
export function BotChannelView() {
  const params = useParams<{ sessionId: string }>();
  const [searchParams, setSearchParams] = useSearchParams<{ thread?: string }>();
  const navigate = useNavigate();
  const { currentSpace } = useSpace();
  const channels = useBotChannels();
  const people = useChatPeople();
  const actions = useBotActions();
  const isMobile = useIsMobile();
  const viewport = useVisualViewport();

  const channel = createMemo(
    () => channels()?.find((candidate) => candidate.id === params.sessionId) ?? null,
  );
  /** The bot that spawned this one, when it is managed. */
  const manager = createMemo(() => {
    const current = channel();
    return current?.managedBy
      ? channels()?.find((candidate) => candidate.id === current.managedBy)
      : undefined;
  });
  const threads = useChatThreads(() => channel()?.id ?? null);
  const thread = createMemo(
    () =>
      [...threads().values()].find((candidate) => candidate.id === searchParams.thread) ??
      null,
  );
  const role = () => currentSpace()?.userRole;
  const mayEdit = () => canEdit(role());
  const readonlyReason = () => {
    const current = channel();
    if (!current) return undefined;
    if (current.archived) return "This bot is archived. Restore it to post.";
    if (current.access === "viewer" || mayEdit()) return undefined;
    return "Only editors can post to this bot.";
  };
  const bot = () => {
    const current = channel();
    return current ? { name: current.title, avatar: current.avatar } : undefined;
  };

  const channelChat = useChatSession({
    sessionId: () => channel()?.id ?? null,
    running: () => channel()?.running ?? false,
    queued: () => channel()?.queued,
    currentUserId: people.currentUserId,
  });
  const threadChat = useChatSession({
    sessionId: () => thread()?.id ?? null,
    running: () => thread()?.running ?? false,
    queued: () => thread()?.queued,
    currentUserId: people.currentUserId,
  });
  const threadRoot = createMemo(() => {
    const seq = thread()?.threadRootSeq;
    return channelChat.messages.find((message) => message.seq === seq) ?? null;
  });

  /** The bot's proposals to change its role, applied by editors. */
  /** The bot's role proposals in `sessionId`, the channel or a thread of it. */
  const roleProposals = (sessionId: string | undefined): RoleProposals => ({
    // Against the role it was made against, where that is known.
    changes: (proposal) =>
      roleChanges(
        proposal.previous !== undefined
          ? proposal.previous
          : (channel()?.rolePrompt ?? null),
        proposal.rolePrompt,
      ),
    status: (proposal) => roleProposalStatus(proposal, channel()?.rolePrompt ?? null),
    apply:
      mayEdit() && sessionId
        ? (proposal) => actions.applyRoleProposal(sessionId, proposal.callId)
        : undefined,
  });

  const [showEditor, setShowEditor] = createSignal(false);
  /** The document a chip opened, shown beside the chat. */
  const [panelDocument, setPanelDocument] = createSignal<ChatDocumentRef | null>(null);
  // The editor and the document panel belong to the bot and channel they were
  // opened for. A chat event refills the channel list with equal channels, and
  // `on` runs on any notification, so only a real id change counts.
  createEffect(
    on(
      () => channel()?.id,
      (channelId, previousChannelId) => {
        if (channelId === previousChannelId) return;
        setShowEditor(false);
        setPanelDocument(null);
      },
      { defer: true },
    ),
  );
  const agentsByRunner = useAgentRunnerAgents(showEditor);

  usePageTitle(() => channel()?.title);

  // The `thread` parameter says which thread is open; the docked panel shows it.
  // Each side reacts only to the other changing, so neither can bounce back.
  const { open: openWindow, close: closeWindow, windows } = useDockedWindows();
  const panelOpen = () => windows().get(THREAD_PANEL)?.open ?? false;

  function openDocument(reference: ChatDocumentRef) {
    setPanelDocument(reference);
    openWindow(DOCUMENT_PANEL, DOCUMENT_PANEL_DEFAULTS);
  }

  /**
   * While the bot works, each commit it makes opens its repository beside the
   * chat, where the preview follows the branch as further commits land. A
   * commit already in the history when the view loads opens nothing.
   */
  function followCommits(
    messages: () => readonly AIChatMessage[],
    running: () => boolean,
  ) {
    createEffect(
      on(
        () => lastCommittedRepository(messages())?.commit,
        (commit, previous) => {
          if (!commit || commit === previous || !untrack(running)) return;
          const latest = untrack(() => lastCommittedRepository(messages()));
          if (latest) openDocument(latest.document);
        },
        { defer: true },
      ),
    );
  }
  followCommits(
    () => channelChat.messages,
    () => (channel()?.running ?? false) || channelChat.isGenerating(),
  );
  followCommits(
    () => threadChat.messages,
    () => (thread()?.running ?? false) || threadChat.isGenerating(),
  );

  createEffect(
    on(
      () => searchParams.thread,
      (threadId) => {
        // After the first registration, which restores the remembered state in a
        // microtask of its own and would otherwise close the panel again.
        if (threadId)
          queueMicrotask(() => openWindow(THREAD_PANEL, THREAD_PANEL_DEFAULTS));
        else if (panelOpen()) closeWindow(THREAD_PANEL);
      },
    ),
  );
  createEffect(
    on(panelOpen, (isOpen, wasOpen) => {
      if (wasOpen && !isOpen && searchParams.thread)
        setSearchParams({ thread: undefined });
      // Remembered as open from an earlier visit, but no thread is picked.
      if (isOpen && !searchParams.thread) closeWindow(THREAD_PANEL);
    }),
  );

  async function openThread(seq: number) {
    const current = channel();
    if (!current) return;
    const id = threads().get(seq)?.id ?? (await actions.openThread(current.id, seq));
    setSearchParams({ thread: id });
  }

  async function archiveBot() {
    const current = channel();
    if (!current) return;
    const confirmed = await confirmDialog(
      `Archive ${current.title}? It keeps its channel and history, but stops taking messages.`,
      { confirmLabel: "Archive bot" },
    );
    if (!confirmed) return;
    await actions.archive(current.id);
    navigate("/");
  }

  async function restoreBot() {
    const current = channel();
    if (!current) return;
    await actions.restore(current.id);
  }

  async function deleteBot() {
    const current = channel();
    if (!current) return;
    const confirmed = await confirmDialog(
      `Delete ${current.title}? Its channel, threads and memory are deleted for everyone.`,
      { tone: "danger", confirmLabel: "Delete bot" },
    );
    if (!confirmed) return;
    await actions.remove(current.id);
    navigate("/");
  }

  return (
    <div
      class="relative flex h-dvh flex-col overflow-hidden max-md:h-(--app-height)"
      // `--app-height` is the layout viewport, which an on-screen keyboard
      // covers; on mobile the view fits the visible part so the composer stays
      // above it. iOS pans the page by `offsetTop` to the focused field, so the
      // view follows along.
      style={
        isMobile()
          ? {
              height: `calc(${viewport().height}px - env(safe-area-inset-top))`,
              transform: `translateY(${viewport().offsetTop}px)`,
            }
          : undefined
      }
    >
      <inset-view class="flex min-h-0 flex-1 md:mr-(--inset-right) md:ml-(--inset-left)">
        <Show
          when={channel()}
          fallback={
            <div class="flex flex-1 items-center justify-center text-neutral-500 text-size-small">
              {channels() ? "This bot does not exist." : ""}
            </div>
          }
        >
          {(current) => (
            <>
              <div class="flex min-w-0 flex-1 flex-col">
                <div class="flex h-12 shrink-0 items-center gap-2 border-neutral-100 border-b px-4">
                  <BotAvatar
                    avatar={current().avatar}
                    class="h-6 w-6 rounded-full text-size-small"
                  />
                  <span class="shrink-0 font-semibold text-neutral-900">
                    {current().title}
                  </span>
                  <Show when={current().managedBy}>
                    <span
                      class="shrink-0 rounded-full bg-neutral-200/70 px-1.5 py-0.5 font-medium text-neutral-600 text-size-extra-small"
                      title={`Managed by ${manager()?.title ?? "another bot"}`}
                    >
                      Managed
                    </span>
                  </Show>
                  <span class="h-5 w-px shrink-0 bg-neutral-200" />
                  <span
                    class="min-w-0 flex-1 truncate text-size-small"
                    classList={{
                      "text-neutral-500": current().nodeOnline !== false,
                      "text-red-600": current().nodeOnline === false,
                    }}
                    title={current().rolePrompt ?? undefined}
                  >
                    {current().rolePrompt ? `${current().rolePrompt} · ` : ""}
                    {runsOn(current())}
                  </span>
                  <Show when={mayEdit()}>
                    <ContextMenu
                      placements="bottom-end"
                      ariaLabel="Bot actions"
                      trigger={
                        <button
                          type="button"
                          slot="trigger"
                          aria-label="Bot actions"
                          class="flex cursor-pointer rounded-md p-1.5 text-neutral-500 transition-colors hover:bg-neutral-100 hover:text-neutral-900 aria-expanded:bg-neutral-100 aria-expanded:text-neutral-900"
                        >
                          <Icon name="context-menu-more" class="h-4 w-4" />
                        </button>
                      }
                    >
                      <ContextMenuItem
                        onClick={(event) => {
                          closeMenu(event);
                          setShowEditor(true);
                        }}
                      >
                        <Icon name="settings" class="h-4 w-4 flex-none" />
                        <span class="text-neutral-900">Edit bot</span>
                      </ContextMenuItem>
                      <ContextMenuItem
                        onClick={(event) => {
                          closeMenu(event);
                          void (current().archived ? restoreBot() : archiveBot());
                        }}
                      >
                        <Icon name="archive" class="h-4 w-4 flex-none" />
                        <span class="text-neutral-900">
                          {current().archived ? "Restore bot" : "Archive bot"}
                        </span>
                      </ContextMenuItem>
                      <ContextMenuSeparator />
                      <ContextMenuItem
                        onClick={(event) => {
                          closeMenu(event);
                          void deleteBot();
                        }}
                      >
                        <Icon
                          name="delete-entry"
                          class="h-4 w-4 flex-none text-red-600"
                        />
                        <span class="text-red-600">Delete bot</span>
                      </ContextMenuItem>
                    </ContextMenu>
                  </Show>
                </div>
                <Show when={current().archived}>
                  <div class="flex shrink-0 items-center gap-2 border-amber-200 border-b bg-amber-50 px-4 py-2 text-amber-800 text-size-small">
                    <Icon name="archive" class="h-4 w-4 flex-none" />
                    <span class="min-w-0 flex-1">
                      This bot is archived; it keeps its history but takes no new
                      messages.
                    </span>
                    <Show when={mayEdit()}>
                      <button
                        type="button"
                        class="cursor-pointer rounded-md border border-amber-300 px-2 py-0.5 font-medium transition-colors hover:bg-amber-100"
                        onClick={() => void restoreBot()}
                      >
                        Restore
                      </button>
                    </Show>
                  </div>
                </Show>
                {/* Keyed by session: the composer's attachments, undo history and
                    scroll state must not carry over to the next bot. */}
                <Show when={current().id} keyed>
                  {(channelId) => (
                    <ChatConversation
                      chat={channelChat}
                      class="flex-1"
                      placeholder={`Message ${current().title}`}
                      emptyTitle={`This is ${current().title}'s channel`}
                      emptyHint={
                        current().rolePrompt ??
                        "Ask anything; everyone in the space sees the conversation."
                      }
                      readonlyReason={readonlyReason()}
                      typing={
                        current().running || channelChat.isGenerating()
                          ? current().title
                          : undefined
                      }
                      bot={bot()}
                      authorOf={people.authorOf}
                      threadOf={(seq) => threads().get(seq)}
                      onOpenThread={(seq) => void openThread(seq)}
                      onOpenDocument={openDocument}
                      roleProposals={roleProposals(channelId)}
                    />
                  )}
                </Show>
              </div>

              <DockedPanel
                id={THREAD_PANEL}
                title={thread()?.title ?? "Thread"}
                defaultSide={THREAD_PANEL_DEFAULTS.side}
                defaultWidth={THREAD_PANEL_DEFAULTS.width}
              >
                <Show when={thread()}>
                  {(open) => (
                    <div class="flex h-full min-h-0 flex-col">
                      <Show when={threadRoot()}>
                        {(root) => (
                          <div class="shrink-0 border-neutral-100 border-b bg-neutral-50 px-4 py-2 text-neutral-600 text-size-small">
                            <div class="line-clamp-4 whitespace-pre-wrap">
                              {root().content}
                            </div>
                          </div>
                        )}
                      </Show>
                      <Show when={open().id} keyed>
                        {(threadId) => (
                          <ChatConversation
                            chat={threadChat}
                            class="flex-1"
                            placeholder="Reply…"
                            emptyTitle="Start the thread"
                            emptyHint={`${current().title} answers here, with the message above in mind.`}
                            readonlyReason={readonlyReason()}
                            typing={
                              open().running || threadChat.isGenerating()
                                ? current().title
                                : undefined
                            }
                            bot={bot()}
                            authorOf={people.authorOf}
                            onOpenDocument={openDocument}
                            roleProposals={roleProposals(threadId)}
                          />
                        )}
                      </Show>
                    </div>
                  )}
                </Show>
              </DockedPanel>

              <Show when={panelDocument()}>
                {(reference) => (
                  <Show when={currentSpace()}>
                    {(space) => (
                      <DocumentPanel reference={reference()} spaceId={space().id} />
                    )}
                  </Show>
                )}
              </Show>

              <BotEditorDialog
                show={showEditor()}
                onUpdateShow={setShowEditor}
                bot={current()}
                agentsByRunner={agentsByRunner() ?? {}}
                onSave={(draft) => actions.update(current().id, draft)}
              />
            </>
          )}
        </Show>
      </inset-view>
    </div>
  );
}
