import { diffWords } from "diff";
import {
  type Accessor,
  createEffect,
  createMemo,
  createSignal,
  on,
  untrack,
} from "solid-js";
import { createStore, reconcile } from "solid-js/store";
import {
  type AIChatMessage,
  api,
  type ChatDocumentRef,
  type ChatMessageRow,
  isUploadAborted,
} from "#api/client.ts";
import type { AIChatMessagesHandle } from "#components/AIChatMessages.tsx";
import type { MessageInputHandle } from "#components/MessageInput.tsx";
import {
  type ChatAttachment,
  type ImageChatAttachment,
  useAIChat,
} from "#composeables/useAIChat.ts";
import { useSpace } from "#composeables/useSpace.ts";
import { useSync } from "#composeables/useSync.ts";
import { useUploads } from "#composeables/useUploads.ts";
import { realtimeTopics } from "#realtime/protocol.ts";
import {
  readStored,
  removeStored,
  storedText,
  writeStored,
} from "#utils/clientStorage.ts";
import { formatFileSize } from "#utils/utils.ts";

const PAGE_SIZE = 200;

type UploadedAttachment = ChatAttachment & { url: string };

const VISION_IMAGE_MEDIA_TYPES = new Set<ImageChatAttachment["mediaType"]>([
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp",
]);

function buildAttachmentContext(attachments: UploadedAttachment[]): string {
  if (attachments.length === 0) return "";
  const fileLines = attachments.map((file) => {
    if (file.isImage) {
      return `- ${file.name} (${file.type || "unknown"}, ${formatFileSize(file.size)}): included directly as an image input`;
    }
    return `- ${file.name} (${file.type || "unknown"}, ${formatFileSize(file.size)}): ${file.url}`;
  });
  return `Attached files:\n${fileLines.join("\n")}\nUse these files when relevant.`;
}

/** `buildUrl` → "Build url", `failed_tests` → "Failed tests", `pr` → "PR". */
function fieldLabel(key: string): string {
  // A key of two letters is an abbreviation: `pr`, `id`.
  if (/^[a-z]{1,2}$/i.test(key)) return key.toUpperCase();
  const words = key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .trim()
    .toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

const MAX_FIELD_CHARS = 80;

function fieldValue(value: unknown): string {
  const text =
    value === null || typeof value !== "object"
      ? String(value)
      : Array.isArray(value) &&
          value.every((item) => item === null || typeof item !== "object")
        ? value.join(", ")
        : JSON.stringify(value);
  return text.length > MAX_FIELD_CHARS ? `${text.slice(0, MAX_FIELD_CHARS - 1)}…` : text;
}

/** An event's payload as labelled fields, the way properties read. */
export function eventFields(data: unknown): Array<{ label: string; value: string }> {
  if (data === undefined) return [];
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    return [{ label: "Data", value: fieldValue(data) }];
  }
  return Object.entries(data).map(([key, value]) => ({
    label: fieldLabel(key),
    value: fieldValue(value),
  }));
}

/** The role text a well-formed `propose_role_update` call proposes, or null. */
function proposedRole(args: string): { rolePrompt: string } | null {
  try {
    const parsed = JSON.parse(args) as { rolePrompt?: unknown };
    if (typeof parsed.rolePrompt !== "string" || !parsed.rolePrompt.trim()) return null;
    return { rolePrompt: parsed.rolePrompt.trim() };
  } catch {
    return null;
  }
}

/**
 * The role as it read when a proposal was made, from the proposal's tool
 * result; undefined for one made before results carried it.
 */
function previousRole(result: string): string | null | undefined {
  try {
    const parsed = JSON.parse(result) as { previous?: unknown };
    if (parsed.previous === null || typeof parsed.previous === "string")
      return parsed.previous;
    return undefined;
  } catch {
    return undefined;
  }
}

export type RoleChange = { text: string; kind: "same" | "add" | "remove" };

/** What a proposal changes in the role it was made against, word by word. */
export function roleChanges(previous: string | null, proposed: string): RoleChange[] {
  return diffWords(previous ?? "", proposed).map((part) => ({
    text: part.value,
    kind: part.added ? "add" : part.removed ? "remove" : "same",
  }));
}

export type RoleProposalStatus = "applied" | "outdated" | "pending";

/**
 * Where a proposal stands, from the log and the role as it reads now: applied
 * once an editor's row says so; outdated when the role moved on since, or it is
 * not known what it was made against; pending otherwise. The server applies the
 * same rule.
 */
export function roleProposalStatus(
  proposal: NonNullable<AIChatMessage["proposal"]>,
  currentRole: string | null,
): RoleProposalStatus {
  if (proposal.applied) return "applied";
  if (proposal.previous === undefined) return "outdated";
  return (proposal.previous ?? "").trim() === (currentRole ?? "").trim()
    ? "pending"
    : "outdated";
}

/** Tools whose turn gets a link to the document they wrote or updated. */
const DOCUMENT_CHANGING_TOOLS = new Set([
  "write_document",
  "edit_document",
  "edit_canvas",
  "update_document_properties",
  "commit_files",
]);

/** Tools whose results name documents, so a later change can show its title. */
const DOCUMENT_REFERENCE_TOOLS = new Set([
  ...DOCUMENT_CHANGING_TOOLS,
  "read_document",
  "get_current_document",
  "search_documents",
  "read_canvas",
]);

function parseJsonObject(text: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** A property value as text: a string, a list of them, or `{ value }`. */
function propertyText(value: unknown): string | undefined {
  if (typeof value === "string") return value.trim() || undefined;
  if (Array.isArray(value) && value.every((item) => typeof item === "string"))
    return value.join(", ").trim() || undefined;
  if (value && typeof value === "object" && "value" in value)
    return propertyText((value as { value: unknown }).value);
  return undefined;
}

/**
 * Every document a tool result mentions, by id, with the title and slug it
 * reported. Results carry a document as `{ document }` or a list of them, and
 * reading one title is what lets a later properties update link to it.
 */
function collectDocumentRefs(value: unknown, found: Map<string, ChatDocumentRef>): void {
  if (Array.isArray(value)) {
    for (const item of value) collectDocumentRefs(item, found);
    return;
  }
  if (!value || typeof value !== "object") return;
  const record = value as Record<string, unknown>;
  if (typeof record.id === "string") {
    const properties = record.properties as Record<string, unknown> | undefined;
    const title = propertyText(properties?.title) ?? propertyText(record.title);
    const slug = typeof record.slug === "string" ? record.slug : undefined;
    if (title || slug) {
      found.set(record.id, {
        id: record.id,
        ...(title ? { title } : {}),
        ...(slug ? { slug } : {}),
      });
    }
  }
  for (const child of Object.values(record)) collectDocumentRefs(child, found);
}

/**
 * The documents each row's tool call wrote or updated, resolved against what
 * the transcript knows about them. Only a successful call counts.
 */
function changedDocumentsIn(
  rows: ChatMessageRow[],
): Map<ChatMessageRow, ChatDocumentRef[]> {
  /** The calls that change a document, whose arguments name the document. */
  const calls = new Map<
    string,
    { name: string; arguments: Record<string, unknown> | null }
  >();
  for (const row of rows) {
    for (const call of row.metadata.tool_calls ?? []) {
      if (!DOCUMENT_CHANGING_TOOLS.has(call.function.name)) continue;
      calls.set(call.id, {
        name: call.function.name,
        arguments: parseJsonObject(call.function.arguments),
      });
    }
  }

  // A title reported anywhere in the loaded transcript names the document, even
  // in a turn that only updated its properties.
  const known = new Map<string, ChatDocumentRef>();
  for (const row of rows) {
    if (row.role !== "tool" || row.metadata.isError) continue;
    const name =
      row.metadata.toolName ??
      (row.metadata.tool_call_id
        ? calls.get(row.metadata.tool_call_id)?.name
        : undefined);
    if (!name || !DOCUMENT_REFERENCE_TOOLS.has(name)) continue;
    const result = parseJsonObject(row.content);
    if (result) collectDocumentRefs(result, known);
  }

  const changed = new Map<ChatMessageRow, ChatDocumentRef[]>();
  for (const row of rows) {
    if (row.role !== "tool" || row.metadata.isError) continue;
    const call = row.metadata.tool_call_id
      ? calls.get(row.metadata.tool_call_id)
      : undefined;
    const name = call?.name ?? row.metadata.toolName;
    if (!name || !DOCUMENT_CHANGING_TOOLS.has(name)) continue;

    const result = parseJsonObject(row.content);
    const mentioned = new Map<string, ChatDocumentRef>();
    if (result) collectDocumentRefs(result, mentioned);
    const argumentDocumentId = call?.arguments?.documentId;
    const documentId =
      typeof argumentDocumentId === "string" && argumentDocumentId.trim()
        ? argumentDocumentId
        : mentioned.keys().next().value;
    if (!documentId) continue;

    const properties = call?.arguments?.properties;
    const argumentTitle =
      properties && typeof properties === "object" && !Array.isArray(properties)
        ? propertyText((properties as Record<string, unknown>).title)
        : undefined;
    const reported = mentioned.get(documentId);
    const earlier = known.get(documentId);
    const reportedSlug =
      result && typeof result.slug === "string" ? result.slug : undefined;
    changed.set(row, [
      {
        id: documentId,
        title: reported?.title ?? argumentTitle ?? earlier?.title,
        slug: reported?.slug ?? reportedSlug ?? earlier?.slug,
      },
    ]);
  }
  return changed;
}

/**
 * A session's log rows as the transcript draws them: an assistant row's tool
 * calls become tool messages of their own, paired with their results by id.
 * A bot's role proposal becomes a proposal of its own instead.
 */
export function rowsToMessages(rows: ChatMessageRow[]): AIChatMessage[] {
  /**
   * Proposals by the call that made them. Their results are not drawn: they
   * only carry the role as it read when proposed, which completes the proposal.
   */
  const proposals = new Map<string, NonNullable<AIChatMessage["proposal"]>>();
  const changed = changedDocumentsIn(rows);
  return rows.flatMap((row): AIChatMessage[] => {
    const timestamp = row.createdAt;
    const { metadata } = row;
    if (row.role === "user") {
      // An editor applying a proposal: drawn on the proposal, not as a message.
      const applied = metadata.roleApplied
        ? proposals.get(metadata.roleApplied.callId)
        : undefined;
      if (applied) {
        applied.applied = { by: row.authorId, at: timestamp };
        return [];
      }
      return [
        {
          role: "user",
          content: row.content,
          timestamp,
          seq: row.seq,
          authorId: row.authorId,
          attachments: metadata.attachments,
          eventFields: eventFields(metadata.event?.data),
          quiet: metadata.quiet,
        },
      ];
    }
    if (row.role === "tool") {
      const proposal = metadata.tool_call_id
        ? proposals.get(metadata.tool_call_id)
        : undefined;
      if (proposal) {
        proposal.previous = previousRole(row.content);
        return [];
      }
      const documents = changed.get(row);
      return [
        {
          role: "tool",
          content: row.content,
          timestamp,
          seq: row.seq,
          ...(documents ? { documents } : {}),
          toolName: metadata.toolName,
          toolCallId: metadata.tool_call_id,
          toolPhase: "result",
          isError: metadata.isError ?? false,
        },
      ];
    }
    return [
      // The model's reasoning, logged with the answer it led to.
      ...(metadata.thinking?.trim()
        ? [
            {
              role: "thinking" as const,
              content: metadata.thinking,
              timestamp,
              seq: row.seq,
            },
          ]
        : []),
      ...(row.content.trim()
        ? [
            {
              role: "assistant" as const,
              content: row.content,
              timestamp,
              seq: row.seq,
              isError: metadata.isError,
              ...(metadata.stopped ? { stopped: true } : {}),
            },
          ]
        : []),
      ...(metadata.tool_calls ?? []).map((call): AIChatMessage => {
        const proposal =
          call.function.name === "propose_role_update"
            ? proposedRole(call.function.arguments)
            : null;
        if (proposal) {
          const shown = { ...proposal, callId: call.id };
          proposals.set(call.id, shown);
          return {
            role: "proposal",
            content: proposal.rolePrompt,
            timestamp,
            seq: row.seq,
            proposal: shown,
          };
        }
        return {
          role: "tool",
          content: call.function.arguments,
          timestamp,
          toolName: call.function.name,
          toolCallId: call.id,
          toolPhase: "call",
          isError: false,
        };
      }),
    ];
  });
}

export type ChatSessionHandle = ReturnType<typeof useChatSession>;

/** What a message with attachments and no text says. */
function attachmentsOnlyText(count: number): string {
  return `Uploaded ${count} attachment${count > 1 ? "s" : ""}`;
}

/** Where a chat's unfinished message lives: in this browser, per space and session. */
function chatDraftKey(spaceId: string | null, sessionId: string | null): string | null {
  return spaceId && sessionId ? `chat-draft:${spaceId}:${sessionId}` : null;
}

/**
 * One chat session's transcript and composer: its rows, the round streaming
 * into it, and posting. Another viewer's round is followed when the session
 * starts running.
 */
export function useChatSession(options: {
  sessionId: Accessor<string | null>;
  /** Whether a round is running, as the session list last said. */
  running: Accessor<boolean>;
  /** Messages waiting for the running round, as the session list last said. */
  queued: Accessor<string[] | undefined>;
  /** The viewer, whose posts show at once. */
  currentUserId: Accessor<string | null>;
}) {
  const { currentSpaceId } = useSpace();
  const { uploadFiles } = useUploads();
  const [messages, setMessages] = createStore<AIChatMessage[]>([]);
  const [hasMore, setHasMore] = createSignal(false);
  const [isGenerating, setIsGenerating] = createSignal(false);
  const [messageInput, setMessageInputValue] = createSignal("");
  /** Sets the draft and remembers it, so leaving a chat and coming back keeps it. */
  function setMessageInput(value: string) {
    setMessageInputValue(value);
    const key = chatDraftKey(currentSpaceId(), options.sessionId());
    if (!key) return;
    if (value) writeStored(key, value, storedText);
    else removeStored(key);
  }
  const [messagesRef, setMessagesRef] = createSignal<AIChatMessagesHandle | null>(null);
  const [messageInputEl, setMessageInputEl] = createSignal<MessageInputHandle | null>(
    null,
  );
  /** The session whose attachments are uploading; other sessions can still post. */
  const [uploadingIn, setUploadingIn] = createSignal<string | null>(null);
  const isUploadingFiles = () => uploadingIn() === options.sessionId();
  const [uploadError, setUploadError] = createSignal("");

  /** Messages the server has queued behind the running round. */
  const queued = () => options.queued() ?? [];

  /**
   * Replaces the transcript with the newest page of the log. `unlessStreaming`
   * drops the page if a round began streaming in meanwhile, which it would wipe.
   */
  async function load(unlessStreaming = false) {
    const spaceId = currentSpaceId();
    const sessionId = options.sessionId();
    if (!spaceId || !sessionId) return;
    const page = await api.chatSessions.messages(spaceId, sessionId, {
      limit: PAGE_SIZE,
    });
    // Switched to another session meanwhile.
    if (options.sessionId() !== sessionId) return;
    if (unlessStreaming && isGenerating()) return;
    // Screen shares are streamed, never stored; a refresh must not drop a tile
    // that is still on screen. Keep only the latest announcement per session.
    const screens = [
      ...new Map(
        messages.flatMap((message) =>
          message.role === "screen" && message.screen
            ? [[message.screen.sessionId, message] as const]
            : [],
        ),
      ).values(),
    ];
    const loaded = rowsToMessages(page.messages);
    // `reconcile` keys rows by log id; screen messages have none, so keep them
    // outside it or the refresh drops the tile.
    if (screens.length) setMessages([...loaded, ...screens]);
    else setMessages(reconcile(loaded));
    setHasMore(page.hasMore);
    // Replacing the rows briefly changes the height; keep a reader who was
    // following at the bottom rather than wherever the scroll lands.
    messagesRef()?.scrollToBottomIfFollowing();
  }

  async function loadOlder() {
    const spaceId = currentSpaceId();
    const sessionId = options.sessionId();
    const first = messages.find((message) => message.seq !== undefined)?.seq;
    if (!spaceId || !sessionId || first === undefined) return;
    const page = await api.chatSessions.messages(spaceId, sessionId, {
      before: first,
      limit: PAGE_SIZE,
    });
    if (options.sessionId() !== sessionId) return;
    setMessages((list) => [...rowsToMessages(page.messages), ...list]);
    setHasMore(page.hasMore);
  }

  const {
    buildDocumentReferenceContext,
    completeResponse,
    cancelGeneration,
    reconnectSession,
    detachStream,
    discardQueued,
  } = useAIChat({
    currentSessionId: options.sessionId,
    currentSpaceId,
    documentId: () => "",
    messages: () => messages,
    setMessages,
    isGenerating,
    setIsGenerating,
    refreshCurrentSession: load,
    scrollToBottomIfFollowing: () => messagesRef()?.scrollToBottomIfFollowing(),
    scrollThinkingToBottom: () => messagesRef()?.scrollThinkingToBottom(),
  });

  /** Shows what was posted, then streams the round answering it. */
  async function follow() {
    if (isGenerating()) return;
    // A stream that starts while the history loads would be wiped by its page.
    await load(true);
    await reconnectSession();
  }

  /** The session whose transcript is loaded; a null blip from a refreshing list must not clear it. */
  let loadedSession: string | null = null;

  createEffect(
    on(options.sessionId, (sessionId) => {
      if (sessionId === loadedSession) return;
      loadedSession = sessionId;
      // The round streamed for the session we left keeps running server-side,
      // but its transcript and its answering state are not this session's.
      detachStream();
      discardQueued();
      setMessages([]);
      setHasMore(false);
      // The draft belongs to the chat it was typed in.
      const draftKey = chatDraftKey(currentSpaceId(), sessionId);
      setMessageInputValue(draftKey ? (readStored(draftKey, storedText) ?? "") : "");
      setUploadError("");
      if (!sessionId) return;
      const running = untrack(options.running);
      void (running ? follow() : load()).then(() => messagesRef()?.scrollToBottom());
    }),
  );

  // Someone else's round; the viewer's own is streaming already.
  createEffect(
    on(
      options.running,
      (running) => {
        if (isGenerating()) return;
        void (running ? follow() : load());
      },
      { defer: true },
    ),
  );

  // Rows that start no round, like quiet events. Any chat event reloads: they
  // coalesce per topic, so which session one names cannot be relied on.
  useSync(currentSpaceId, [realtimeTopics.chat], () => {
    if (!isGenerating() && options.sessionId()) void load(true);
  });

  // Sending while a round runs queues the message for the next one.
  const canSend = createMemo(() => !isUploadingFiles());

  async function sendMessage() {
    if (!canSend()) return;
    const spaceId = currentSpaceId();
    const sessionId = options.sessionId();
    if (!spaceId || !sessionId) return;

    const message = messageInput().trim();
    const attachmentsToUpload = [...(messageInputEl()?.pendingAttachments() ?? [])];
    setUploadError("");

    let uploadedAttachments: UploadedAttachment[] = [];
    if (attachmentsToUpload.length > 0) {
      setUploadingIn(sessionId);
      try {
        const results = await uploadFiles(
          attachmentsToUpload.map((attachment) => attachment.file),
          { spaceId, errorToast: false },
        );
        // Uploads take a while; the viewer may have opened another chat since.
        if (options.sessionId() !== sessionId) return;
        uploadedAttachments = results.map((result, index) => {
          const attachment = attachmentsToUpload[index];
          return {
            key: result.key as string,
            url: result.url as string,
            name: attachment.name,
            type: attachment.type,
            size: attachment.size,
            isImage: VISION_IMAGE_MEDIA_TYPES.has(
              attachment.type as ImageChatAttachment["mediaType"],
            ),
          };
        });
      } catch (error) {
        if (!isUploadAborted(error) && options.sessionId() === sessionId) {
          setUploadError(
            error instanceof Error ? error.message : "Failed to upload attachments",
          );
        }
        return;
      } finally {
        if (uploadingIn() === sessionId) setUploadingIn(null);
      }
    }

    const userDisplayText = message || attachmentsOnlyText(uploadedAttachments.length);
    const additionalContext = [
      buildDocumentReferenceContext(message),
      buildAttachmentContext(uploadedAttachments),
    ]
      .filter(Boolean)
      .join("\n\n");
    const imageAttachments: ImageChatAttachment[] = uploadedAttachments.flatMap(
      (attachment) =>
        attachment.isImage
          ? [
              {
                key: attachment.key,
                mediaType: attachment.type as ImageChatAttachment["mediaType"],
              },
            ]
          : [],
    );

    // While a round streams the message is queued and shown above the composer
    // instead; the transcript gets it once that round ends.
    if (!isGenerating()) {
      setMessages(messages.length, {
        role: "user",
        content: userDisplayText,
        timestamp: Date.now(),
        authorId: options.currentUserId(),
        attachments: uploadedAttachments,
      });
    }
    setMessageInput("");
    messageInputEl()?.clearAttachments();
    messagesRef()?.scrollToBottom();

    await completeResponse(
      userDisplayText,
      additionalContext,
      imageAttachments,
      uploadedAttachments.map(({ key, name, type, size, isImage }) => ({
        key,
        name,
        type,
        size,
        isImage,
      })),
    );
  }

  /** Whether the viewer may rewind to `message`: one of their own logged posts. */
  function canRevert(message: AIChatMessage): boolean {
    const userId = options.currentUserId();
    return (
      message.role === "user" &&
      message.seq !== undefined &&
      !!userId &&
      message.authorId === userId &&
      !message.quiet
    );
  }

  /**
   * Rewinds the session to the viewer's message `seq` and puts that message
   * back in the composer, its attachments included, to edit and post again.
   */
  async function revertTo(seq: number) {
    const spaceId = currentSpaceId();
    const sessionId = options.sessionId();
    if (!spaceId || !sessionId) return;
    const reverted = await api.chatSessions.revert(spaceId, sessionId, seq);
    if (options.sessionId() !== sessionId) return;
    // The server stopped any round; what this page streams of it is rewound too.
    detachStream();
    discardQueued();
    // Uploads are files again, as if just picked: posting uploads them anew.
    const files = await Promise.all(
      reverted.attachments.map(async (attachment) => {
        const response = await fetch(attachment.url, { credentials: "same-origin" });
        if (!response.ok) throw new Error(`Could not restore ${attachment.name}`);
        return new File([await response.blob()], attachment.name, {
          type: attachment.type,
        });
      }),
    );
    if (options.sessionId() !== sessionId) return;
    const placeholder =
      reverted.attachments.length > 0 &&
      reverted.content === attachmentsOnlyText(reverted.attachments.length);
    setMessageInput(placeholder ? "" : reverted.content);
    messageInputEl()?.clearAttachments();
    messageInputEl()?.addFiles(files);
    await load();
    messageInputEl()?.focus();
  }

  return {
    currentSpaceId,
    sessionId: options.sessionId,
    messages,
    hasMore,
    loadOlder,
    isGenerating,
    messageInput,
    setMessageInput,
    setMessagesRef,
    messageInputEl,
    setMessageInputEl,
    isUploadingFiles,
    uploadError,
    canSend,
    sendMessage,
    cancelGeneration,
    canRevert,
    revertTo,
    /** Messages the server holds behind the round it is answering. */
    queued,
  };
}

/** A commit result `{commit, document}` as the commit tool or `vektor commit` print it. */
function commitResultIn(
  content: string,
): { commit: string; document: ChatDocumentRef } | null {
  // The tool's result is the object itself; a shell prints it on a line of its own.
  for (const candidate of [content, ...content.split("\n")]) {
    if (!candidate.trimStart().startsWith("{")) continue;
    const result = parseJsonObject(candidate);
    const document = result?.document as ChatDocumentRef | undefined;
    if (
      typeof result?.commit === "string" &&
      /^[0-9a-f]{40}$/.test(result.commit) &&
      typeof document?.id === "string"
    ) {
      return { commit: result.commit, document };
    }
  }
  return null;
}

/**
 * The repository the bot's latest commit in `messages` went to, whether through
 * `commit_files` or `vektor commit` in its shell. Read from the tool results
 * themselves rather than the transcript's document links, which a streaming
 * round does not have yet.
 */
export function lastCommittedRepository(
  messages: readonly AIChatMessage[],
): { commit: string; document: ChatDocumentRef } | null {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.role !== "tool" || message.toolPhase !== "result" || message.isError) {
      continue;
    }
    const found = commitResultIn(message.content);
    if (found) return found;
  }
  return null;
}
