import { useNavigate, useParams, useSearchParams } from "@solidjs/router";
import {
  createComputed,
  createEffect,
  createMemo,
  createSignal,
  on,
  Show,
  untrack,
} from "solid-js";
import { canEdit, channelOfBotPrincipal } from "#acl/permissions.ts";
import { type AIChatMessage, api, type ChatDocumentRef } from "#api/client.ts";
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
import { FilePreviews } from "#components/FilePreviews.tsx";
import { Icon } from "#components/Icon.tsx";
import { ThreadsMenu } from "#components/ThreadsMenu.tsx";
import { useQueryClient } from "#composeables/query.ts";
import {
  useBotActions,
  useBotChannels,
  useChatPeople,
  useChatThreads,
} from "#composeables/useBotChannels.ts";
import { useChatConnections } from "#composeables/useChatConnections.ts";
import {
  lastCommittedRepository,
  roleChanges,
  roleProposalStatus,
  useChatSession,
} from "#composeables/useChatSession.ts";
import { confirmDialog } from "#composeables/useDialogs.ts";
import { useDockedWindows } from "#composeables/useDockedWindows.ts";
import { useDraftPanels } from "#composeables/useDraftPanels.ts";
import { useExtensionDrafts } from "#composeables/useExtensionDrafts.ts";
import { useIsMobile } from "#composeables/useIsMobile.ts";
import { usePageTitle } from "#composeables/usePageTitle.ts";
import { useReferenceUploads } from "#composeables/useReferenceUploads.ts";
import { useSpace } from "#composeables/useSpace.ts";
import { useVisualViewport } from "#composeables/useVisualViewport.ts";

const THREAD_PANEL = "bot-thread";
const THREAD_PANEL_DEFAULTS = { side: "right", width: 400 } as const;
const IMAGES_PANEL = "bot-images";
const IMAGES_PANEL_DEFAULTS = { side: "right", width: 360 } as const;
const EMPTY_IMAGE_SELECTION = new Set<string>();

function closeMenu(event: Event) {
  (event.currentTarget as Element).dispatchEvent(
    new CustomEvent("exit", { bubbles: true }),
  );
}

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
  const manager = createMemo(() => {
    const current = channel();
    return current?.managedBy
      ? channels()?.find((candidate) => candidate.id === current.managedBy)
      : undefined;
  });
  const threads = useChatThreads(() => channel()?.id ?? null);
  const thread = createMemo(() => {
    const id = searchParams.thread;
    return typeof id === "string" ? (threads.byId().get(id) ?? null) : null;
  });
  const role = () => currentSpace()?.userRole;
  const mayEdit = () => {
    const current = channel();
    if (!current) return false;
    if (current.visibility === "private") {
      return current.createdBy === people.currentUserId();
    }
    return canEdit(role());
  };
  const readonlyReason = () => {
    const current = channel();
    if (!current) return undefined;
    if (current.archived) return "This bot is archived. Restore it to post.";
    return undefined;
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
  const channelConnections = useChatConnections(channelChat, people.currentUserId);
  const threadConnections = useChatConnections(threadChat, people.currentUserId);
  const threadRoot = createMemo(() => {
    const seq = thread()?.threadRootSeq;
    return channelChat.messages.find((message) => message.seq === seq) ?? null;
  });

  /** A channel opens calm, unless something in it is new, still going or closed. */
  const [calm, setCalm] = createSignal(true);
  createComputed(
    on([() => channel()?.id, () => channel()?.running], ([id], previous) => {
      const current = channel();
      if (current?.running) setCalm(false);
      else if (id !== previous?.[0]) setCalm(!current?.unreadCount);
    }),
  );
  const focused = () => calm() && !channel()?.archived && !channelChat.loadError();
  const focusTitle = () => {
    const id = people.currentUserId();
    const name = id ? people.authorOf(id)?.name : undefined;
    return name ? `What should we focus on, ${name}?` : "What should we focus on?";
  };

  const queryClient = useQueryClient();
  const latestChannelSeq = createMemo(() => {
    let latest = 0;
    for (const message of channelChat.messages) {
      if (message.seq !== undefined && message.seq > latest) latest = message.seq;
    }
    return latest;
  });
  let markedReadKey = "";
  let pendingReadKey = "";
  createEffect(
    on(
      () => {
        const id = channel()?.id;
        const seq = latestChannelSeq();
        return id && seq > 0 && !focused() ? `${id}:${seq}` : null;
      },
      (key) => {
        const spaceId = currentSpace()?.id;
        const sessionId = channel()?.id;
        const seq = latestChannelSeq();
        if (!key || !spaceId || !sessionId || seq <= 0) return;
        if (key === markedReadKey || key === pendingReadKey) return;
        pendingReadKey = key;
        void api.chatSessions
          .markRead(spaceId, sessionId, seq)
          .then((lastReadSeq) => {
            if (pendingReadKey === key) pendingReadKey = "";
            if (lastReadSeq >= seq) markedReadKey = key;
            queryClient.invalidateQueries({ queryKey: ["chat-channels", spaceId] });
          })
          .catch(() => {
            if (pendingReadKey === key) pendingReadKey = "";
          });
      },
    ),
  );

  const decideApproval = (sessionId: string | undefined) =>
    mayEdit() && sessionId
      ? (id: string, approved: boolean) => actions.decideApproval(sessionId, id, approved)
      : undefined;

  const roleProposals = (sessionId: string | undefined): RoleProposals => ({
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
  const [panelDocument, setPanelDocument] = createSignal<ChatDocumentRef | null>(null);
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

  usePageTitle(() => channel()?.title);

  const { open: openWindow, close: closeWindow, windows } = useDockedWindows();
  const panelOpen = () => windows().get(THREAD_PANEL)?.open ?? false;
  const imagesPanelOpen = () => windows().get(IMAGES_PANEL)?.open ?? false;
  const [imagesScope, setImagesScope] = createSignal<"channel" | "thread">("channel");
  const activeImagesReferenceId = createMemo(() =>
    imagesScope() === "thread" && thread()?.id ? thread()?.id : channel()?.id,
  );
  const chatUploads = useReferenceUploads(
    () => currentSpace()?.id,
    activeImagesReferenceId,
    imagesPanelOpen,
  );

  function toggleImagesPanel() {
    if (imagesPanelOpen()) {
      closeWindow(IMAGES_PANEL);
    } else {
      openWindow(IMAGES_PANEL, IMAGES_PANEL_DEFAULTS);
    }
  }

  function openDocument(reference: ChatDocumentRef) {
    setPanelDocument(reference);
    openWindow(DOCUMENT_PANEL, DOCUMENT_PANEL_DEFAULTS);
  }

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

  /** While the bot is at work, shows what it is building; closing the panel lasts until it saves again. */
  const { open: openDraft } = useDraftPanels();
  const drafts = useExtensionDrafts();
  const ownDrafts = createMemo(() =>
    drafts().filter(
      ({ createdBy }) => channelOfBotPrincipal(createdBy) === params.sessionId,
    ),
  );
  createEffect(
    on(ownDrafts, (current, previous) => {
      const running =
        channel()?.running || thread()?.running || channelChat.isGenerating();
      if (!running || !previous) return;
      for (const { id, updatedAt } of current) {
        const before = previous.find((draft) => draft.id === id);
        if (before?.updatedAt !== updatedAt) openDraft(id);
      }
    }),
  );

  createEffect(
    on(
      () => searchParams.thread,
      (threadId) => {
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
      if (isOpen && !searchParams.thread) closeWindow(THREAD_PANEL);
    }),
  );

  const isThreadRunning = (threadId: string) =>
    threads.byId().get(threadId)?.running ?? false;
  const showThread = (threadId: string) => setSearchParams({ thread: threadId });

  async function openThread(seq: number) {
    const current = channel();
    if (!current) return;
    const id =
      threads.byRootSeq().get(seq)?.id ?? (await actions.openThread(current.id, seq));
    showThread(id);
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
      style={
        isMobile()
          ? {
              height: `calc(${viewport().height}px - var(--safe-area-top))`,
              // Only when the keyboard shifts the visual viewport: a transform here would
              // make the view a stacking context, keeping the dock's fade above the composer.
              transform:
                viewport().offsetTop === 0
                  ? undefined
                  : `translateY(${viewport().offsetTop}px)`,
            }
          : undefined
      }
    >
      <inset-view class="flex min-h-0 flex-1 content-pane">
        <Show
          when={channel()}
          fallback={
            <div class="flex flex-1 items-center justify-center text-neutral-500 text-size-small">
              <Show
                when={channels()}
                fallback={<Icon class="h-5 w-5 animate-spin" name="spinner" />}
              >
                This bot does not exist.
              </Show>
            </div>
          }
        >
          {(current) => (
            <>
              <div class="flex min-w-0 flex-1 flex-col">
                <div class="flex h-12 shrink-0 items-center gap-2 border-line border-b bg-neutral-10 px-4 max-md:h-14 max-md:gap-2.5 max-md:pr-3 max-md:pl-6">
                  <BotAvatar
                    avatar={current().avatar}
                    class="h-6 w-6 rounded-full text-size-small max-md:h-9 max-md:w-9 max-md:text-size-medium"
                  />
                  <div class="min-w-0 max-md:flex-1">
                    <div class="flex min-w-0 items-center gap-2">
                      <span class="min-w-0 truncate font-semibold text-neutral-900">
                        {current().title}
                      </span>
                      <Show when={current().visibility === "private"}>
                        <span
                          class="shrink-0 rounded-full bg-neutral-200/70 px-1.5 py-0.5 font-medium text-neutral-600 text-size-extra-small"
                          title="Only you can see and use this chat"
                        >
                          Private
                        </span>
                      </Show>
                      <Show when={current().managedBy}>
                        <span
                          class="shrink-0 rounded-full bg-neutral-200/70 px-1.5 py-0.5 font-medium text-neutral-600 text-size-extra-small"
                          title={`Managed by ${manager()?.title ?? "another bot"}`}
                        >
                          Managed
                        </span>
                      </Show>
                    </div>
                  </div>
                  <span class="flex-1 max-md:hidden" />
                  <ThreadsMenu
                    threads={threads.groups()}
                    openThreadId={thread()?.id}
                    onOpen={showThread}
                  />
                  <button
                    type="button"
                    aria-label="Chat images"
                    title="Chat images"
                    aria-pressed={imagesPanelOpen()}
                    class="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-control text-neutral-500 transition-colors hover:bg-neutral-100 hover:text-neutral-900 aria-pressed:bg-neutral-100 aria-pressed:text-neutral-900 max-md:h-11 max-md:w-11 max-md:active:bg-neutral-200"
                    onClick={toggleImagesPanel}
                  >
                    <Icon name="image" class="h-4 w-4 max-md:h-5 max-md:w-5" />
                  </button>
                  <Show when={mayEdit()}>
                    <ContextMenu
                      placements="bottom-end"
                      ariaLabel="Bot actions"
                      trigger={
                        <button
                          type="button"
                          slot="trigger"
                          aria-label="Bot actions"
                          class="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-control text-neutral-500 transition-colors hover:bg-neutral-100 hover:text-neutral-900 aria-expanded:bg-neutral-100 aria-expanded:text-neutral-900 max-md:h-11 max-md:w-11 max-md:active:bg-neutral-200"
                        >
                          <Icon
                            name="context-menu-more"
                            class="h-4 w-4 max-md:h-5 max-md:w-5"
                          />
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
                {}
                <Show when={current().id} keyed>
                  {(channelId) => (
                    <ChatConversation
                      chat={channelChat}
                      class="flex-1"
                      placeholder={
                        focused()
                          ? `Ask ${current().title} or type @ to mention…`
                          : `Reply to ${current().title}…`
                      }
                      focusTitle={focused() ? focusTitle() : undefined}
                      onLeaveFocus={() => setCalm(false)}
                      unread={Boolean(current().unreadCount)}
                      shared={current().visibility === "space"}
                      emptyTitle={`This is ${current().title}'s channel`}
                      emptyHint={
                        current().rolePrompt ??
                        (current().visibility === "private"
                          ? "Only you can see this conversation."
                          : "Ask anything; everyone in the space sees the conversation.")
                      }
                      readonlyReason={readonlyReason()}
                      typing={
                        current().running || channelChat.isGenerating()
                          ? current().title
                          : undefined
                      }
                      bot={bot()}
                      authorOf={people.authorOf}
                      threadOf={(seq) => threads.byRootSeq().get(seq)}
                      onOpenThread={(seq) => void openThread(seq)}
                      onOpenAgentThread={showThread}
                      isThreadRunning={isThreadRunning}
                      onOpenDocument={openDocument}
                      roleProposals={roleProposals(channelId)}
                      onDecideApproval={decideApproval(channelId)}
                      connections={channelConnections}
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
                            placeholder="Reply in thread…"
                            shared={current().visibility === "space"}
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
                            threadOf={(seq) => threads.byRootSeq().get(seq)}
                            onOpenThread={(seq) => void openThread(seq)}
                            existingThreadsOnly
                            onOpenAgentThread={showThread}
                            isThreadRunning={isThreadRunning}
                            onOpenDocument={openDocument}
                            roleProposals={roleProposals(threadId)}
                            onDecideApproval={decideApproval(threadId)}
                            connections={threadConnections}
                          />
                        )}
                      </Show>
                    </div>
                  )}
                </Show>
              </DockedPanel>

              <DockedPanel
                id={IMAGES_PANEL}
                title="Images"
                defaultSide={IMAGES_PANEL_DEFAULTS.side}
                defaultWidth={IMAGES_PANEL_DEFAULTS.width}
              >
                <div class="flex h-full min-h-0 flex-col">
                  <Show when={thread()}>
                    <div class="flex shrink-0 items-center gap-1 border-neutral-100 border-b px-3 py-2">
                      <button
                        type="button"
                        class="cursor-pointer rounded-md px-2.5 py-1 font-medium text-size-small transition-colors"
                        classList={{
                          "bg-neutral-100 text-neutral-900": imagesScope() === "channel",
                          "text-neutral-500 hover:text-neutral-900":
                            imagesScope() !== "channel",
                        }}
                        onClick={() => setImagesScope("channel")}
                      >
                        Channel
                      </button>
                      <button
                        type="button"
                        class="cursor-pointer rounded-md px-2.5 py-1 font-medium text-size-small transition-colors"
                        classList={{
                          "bg-neutral-100 text-neutral-900": imagesScope() === "thread",
                          "text-neutral-500 hover:text-neutral-900":
                            imagesScope() !== "thread",
                        }}
                        onClick={() => setImagesScope("thread")}
                      >
                        Thread
                      </button>
                    </div>
                  </Show>
                  <div class="min-h-0 flex-1 overflow-y-auto p-3">
                    <Show
                      when={!chatUploads.isLoading()}
                      fallback={
                        <div class="flex items-center justify-center py-8 text-neutral-400">
                          <Icon class="h-5 w-5 animate-spin" name="spinner" />
                        </div>
                      }
                    >
                      <Show
                        when={chatUploads.images().length > 0}
                        fallback={
                          <div class="py-8 text-center text-neutral-500 text-size-small">
                            No images uploaded here yet.
                          </div>
                        }
                      >
                        <FilePreviews
                          items={chatUploads.images()}
                          selectedIds={EMPTY_IMAGE_SELECTION}
                          onToggleSelect={() => undefined}
                          expanded
                          onExpand={() => undefined}
                        />
                      </Show>
                    </Show>
                  </div>
                </div>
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
                onSave={(draft) => actions.update(current().id, draft)}
              />
            </>
          )}
        </Show>
      </inset-view>
    </div>
  );
}
