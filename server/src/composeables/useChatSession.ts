import { diffWords } from "diff";
import { type Accessor, createEffect, createSignal, on, untrack } from "solid-js";
import { createStore, reconcile } from "solid-js/store";
import {
  type AIChatMessage,
  api,
  type ChatDocumentRef,
  type ChatMessageRow,
} from "#api/client.ts";
export interface AIChatMessagesHandle {
  scrollToBottom: () => void;
  scrollToBottomIfFollowing: () => void;
  scrollThinkingToBottom: () => void;
}

import type { ChatComposerHandle } from "#components/ChatComposer.tsx";
import {
  type ChatAttachment,
  type ImageChatAttachment,
  useAIChat,
} from "#composeables/useAIChat.ts";
import { useSpace } from "#composeables/useSpace.ts";
import { useSync } from "#composeables/useSync.ts";
import { realtimeTopics } from "#realtime/protocol.ts";
import { connectRequestIn } from "#utils/connectRequest.ts";
import { reportedTaskIn, startedTaskIn } from "#utils/subagentTask.ts";
import { formatFileSize } from "#utils/utils.ts";

const PAGE_SIZE = 200;

type UploadedAttachment = ChatAttachment & { url: string };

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

function fieldLabel(key: string): string {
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

function proposedRole(args: string): { rolePrompt: string } | null {
  try {
    const parsed = JSON.parse(args) as { rolePrompt?: unknown };
    if (typeof parsed.rolePrompt !== "string" || !parsed.rolePrompt.trim()) return null;
    return { rolePrompt: parsed.rolePrompt.trim() };
  } catch {
    return null;
  }
}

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

export function roleChanges(previous: string | null, proposed: string): RoleChange[] {
  return diffWords(previous ?? "", proposed).map((part) => ({
    text: part.value,
    kind: part.added ? "add" : part.removed ? "remove" : "same",
  }));
}

export type RoleProposalStatus = "applied" | "outdated" | "pending";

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

const DOCUMENT_CHANGING_TOOLS = new Set([
  "write_document",
  "edit_document",
  "edit_canvas",
  "update_document_properties",
  "commit_files",
]);

const DOCUMENT_REFERENCE_TOOLS = new Set([
  ...DOCUMENT_CHANGING_TOOLS,
  "read_document",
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

function propertyText(value: unknown): string | undefined {
  if (typeof value === "string") return value.trim() || undefined;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) {
    const items = value
      .map((item) => propertyText(item))
      .filter((item): item is string => item !== undefined);
    return items.length ? items.join(", ") : undefined;
  }
  if (value && typeof value === "object" && "value" in value)
    return propertyText((value as { value: unknown }).value);
  return undefined;
}

function normalizePropertyPatch(raw: unknown): Record<string, string | null> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const normalized: Record<string, string | null> = {};
  let hasAny = false;
  for (const [key, value] of Object.entries(raw)) {
    if (key.startsWith("_")) continue;
    normalized[key] = value === null ? null : (propertyText(value) ?? null);
    hasAny = true;
  }
  return hasAny ? normalized : undefined;
}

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

function changedDocumentsIn(
  rows: ChatMessageRow[],
): Map<ChatMessageRow, ChatDocumentRef[]> {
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
    const propertyChanges =
      name === "update_document_properties"
        ? normalizePropertyPatch(properties)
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
        ...(propertyChanges ? { properties: propertyChanges } : {}),
      },
    ]);
  }
  return changed;
}

function rowsToMessages(rows: ChatMessageRow[]): AIChatMessage[] {
  const proposals = new Map<string, NonNullable<AIChatMessage["proposal"]>>();
  const changed = changedDocumentsIn(rows);
  return rows.flatMap((row): AIChatMessage[] => {
    const timestamp = row.createdAt;
    const { metadata } = row;
    if (row.role === "user") {
      const applied = metadata.roleApplied
        ? proposals.get(metadata.roleApplied.callId)
        : undefined;
      if (applied) {
        applied.applied = { by: row.authorId, at: timestamp };
        return [];
      }
      const task = reportedTaskIn(metadata);
      return [
        {
          role: "user",
          ...(task ? { task } : {}),
          ...(metadata.fromBot ? { fromBot: true } : {}),
          content: row.content,
          timestamp,
          seq: row.seq,
          authorId: row.authorId,
          attachments: metadata.attachments,
          eventFields: eventFields(metadata.event?.data),
          agent: metadata.agent,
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
      const documents = metadata.documents?.length
        ? metadata.documents
        : changed.get(row);
      const connect = metadata.isError
        ? null
        : connectRequestIn(metadata.toolName, row.content);
      const task = metadata.isError
        ? null
        : startedTaskIn(metadata.toolName, row.content);
      return [
        {
          role: connect ? "connect" : task ? "task" : "tool",
          ...(connect ? { connect } : {}),
          ...(task ? { task } : {}),
          content: row.content,
          timestamp,
          seq: row.seq,
          ...(documents ? { documents } : {}),
          toolName: metadata.toolName,
          toolCallId: metadata.tool_call_id,
          toolPhase: "result",
          isError: metadata.isError ?? false,
          agent: metadata.agent,
        },
      ];
    }
    return [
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
              agent: metadata.agent,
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
          agent: metadata.agent,
        };
      }),
    ];
  });
}

export type ChatSessionHandle = ReturnType<typeof useChatSession>;

function attachmentsOnlyText(count: number): string {
  return `Uploaded ${count} attachment${count > 1 ? "s" : ""}`;
}

function chatDraftKey(spaceId: string | null, sessionId: string | null): string | null {
  return spaceId && sessionId ? `chat:${spaceId}:${sessionId}` : null;
}

export function useChatSession(options: {
  sessionId: Accessor<string | null>;
  running: Accessor<boolean>;
  queued: Accessor<string[] | undefined>;
  currentUserId: Accessor<string | null>;
}) {
  const { currentSpaceId } = useSpace();
  const [messages, setMessages] = createStore<AIChatMessage[]>([]);
  const [hasMore, setHasMore] = createSignal(false);
  const [isGenerating, setIsGenerating] = createSignal(false);
  const [isLoading, setIsLoading] = createSignal(false);
  const [loadError, setLoadError] = createSignal<string | null>(null);
  let loadToken = 0;
  const [messagesRef, setMessagesRef] = createSignal<AIChatMessagesHandle | null>(null);
  const [composerEl, setComposerEl] = createSignal<ChatComposerHandle | null>(null);
  const draftKey = () => chatDraftKey(currentSpaceId(), options.sessionId());

  const queued = () => options.queued() ?? [];

  async function performLoad(unlessStreaming = false) {
    const spaceId = currentSpaceId();
    const sessionId = options.sessionId();
    if (!spaceId || !sessionId) return;
    const token = ++loadToken;
    setIsLoading(true);
    setLoadError(null);
    let page: Awaited<ReturnType<typeof api.chatSessions.messages>>;
    try {
      page = await api.chatSessions.messages(spaceId, sessionId, {
        limit: PAGE_SIZE,
      });
    } catch (error) {
      if (token === loadToken) {
        setIsLoading(false);
        setLoadError(
          error instanceof Error && error.message
            ? error.message
            : "Could not load messages.",
        );
      }
      throw error;
    }
    if (token === loadToken) setIsLoading(false);
    if (options.sessionId() !== sessionId) return;
    if (unlessStreaming && isGenerating()) return;
    setLoadError(null);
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
    const firstLoadedSeq = page.messages.length
      ? Math.min(...page.messages.map((row) => row.seq))
      : undefined;
    const older =
      firstLoadedSeq === undefined
        ? []
        : messages.filter(
            (message) => message.seq !== undefined && message.seq < firstLoadedSeq,
          );
    // Optimistic/streaming messages have no seq yet. Keep the ones the server
    // has not returned, and drop the copies it has already persisted so the
    // finished turn is not rendered twice. Only match rows newer than the last
    // message that was already synced, so identical older messages cannot
    // consume a fresh pending one.
    const firstPendingIndex = messages.findIndex(
      (message) => message.seq === undefined && message.role !== "screen",
    );
    let pendingBoundary = -1;
    if (firstPendingIndex > 0) {
      for (const message of messages.slice(0, firstPendingIndex)) {
        if (message.seq !== undefined && message.seq > pendingBoundary) {
          pendingBoundary = message.seq;
        }
      }
    }
    const pendingCounts = new Map<string, number>();
    if (firstPendingIndex !== -1) {
      for (const message of loaded) {
        if (message.seq === undefined || message.seq <= pendingBoundary) continue;
        const key = `${message.role}\u0000${message.content}`;
        pendingCounts.set(key, (pendingCounts.get(key) ?? 0) + 1);
      }
    }
    // Screens are stream-only and re-added below, deduplicated per session.
    const pending = messages.filter((message) => {
      if (message.seq !== undefined || message.role === "screen") return false;
      const key = `${message.role}\u0000${message.content}`;
      const remaining = pendingCounts.get(key) ?? 0;
      if (remaining === 0) return true;
      pendingCounts.set(key, remaining - 1);
      return false;
    });
    if (screens.length || older.length || pending.length) {
      setMessages([...older, ...loaded, ...pending, ...screens]);
    } else {
      setMessages(reconcile(loaded));
    }
    setHasMore(page.hasMore);
    messagesRef()?.scrollToBottomIfFollowing();
  }

  let activeLoad: Promise<void> | null = null;
  let activeLoadSession: string | null = null;
  let reloadAfterLoad = false;
  let reloadUnlessStreaming = true;

  function load(unlessStreaming = false): Promise<void> {
    const sessionId = options.sessionId();
    if (activeLoad && activeLoadSession === sessionId) {
      reloadAfterLoad = true;
      reloadUnlessStreaming &&= unlessStreaming;
      return activeLoad;
    }
    const run = performLoad(unlessStreaming);
    activeLoad = run;
    activeLoadSession = sessionId;
    return run.finally(() => {
      if (activeLoad !== run) return;
      activeLoad = null;
      activeLoadSession = null;
      if (!reloadAfterLoad) return;
      reloadAfterLoad = false;
      const nextUnlessStreaming = reloadUnlessStreaming;
      reloadUnlessStreaming = true;
      void load(nextUnlessStreaming).catch(() => undefined);
    });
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
    sessionRunning: options.running,
    refreshCurrentSession: load,
    scrollToBottomIfFollowing: () => messagesRef()?.scrollToBottomIfFollowing(),
    scrollThinkingToBottom: () => messagesRef()?.scrollThinkingToBottom(),
  });

  async function follow() {
    if (isGenerating()) return;
    await load(true);
    await reconnectSession();
  }

  let loadedSession: string | null = null;

  createEffect(
    on(options.sessionId, (sessionId) => {
      if (sessionId === loadedSession) return;
      loadedSession = sessionId;
      detachStream();
      discardQueued();
      setMessages([]);
      setHasMore(false);
      setLoadError(null);
      setIsLoading(Boolean(sessionId));
      if (!sessionId) return;
      const running = untrack(options.running);
      void (running ? follow() : load())
        .then(() => messagesRef()?.scrollToBottom())
        .catch(() => undefined);
    }),
  );

  let lastRunning = untrack(() => options.running());

  createEffect(
    on(options.running, (running) => {
      if (running === lastRunning) return;
      lastRunning = running;
      if (isGenerating()) return;
      void (running ? follow() : load()).catch(() => undefined);
    }),
  );

  useSync(currentSpaceId, [realtimeTopics.chat], () => {
    if (!isGenerating() && options.sessionId()) {
      void load(true).catch(() => undefined);
    }
  });

  async function sendMessage(
    payload: {
      markdown?: string;
      attachments?: UploadedAttachment[];
      additionalContext?: string;
    } = {},
  ) {
    const spaceId = currentSpaceId();
    const sessionId = options.sessionId();
    if (!spaceId || !sessionId) return;

    const message = (payload.markdown ?? "").trim();
    const uploadedAttachments = payload.attachments ?? [];
    if (!message && uploadedAttachments.length === 0) return;

    const userDisplayText = message || attachmentsOnlyText(uploadedAttachments.length);
    const additionalContext = [
      payload.additionalContext?.trim(),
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

    // Always show the message immediately, including when it is queued behind
    // the running turn. It stays pending until the server persists it, and
    // performLoad replaces it with the stored row. Hiding queued messages made
    // them look eaten until a manual reload.
    setMessages(messages.length, {
      role: "user",
      content: userDisplayText,
      timestamp: Date.now(),
      authorId: options.currentUserId(),
      attachments: uploadedAttachments,
    });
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

  async function revertTo(seq: number) {
    const spaceId = currentSpaceId();
    const sessionId = options.sessionId();
    if (!spaceId || !sessionId) return;
    const reverted = await api.chatSessions.revert(spaceId, sessionId, seq);
    if (options.sessionId() !== sessionId) return;
    detachStream();
    discardQueued();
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
    const composer = composerEl();
    composer?.setContent({ markdown: placeholder ? "" : reverted.content });
    composer?.addFiles(files);
    await load();
    composer?.focus();
  }

  return {
    currentSpaceId,
    sessionId: options.sessionId,
    messages,
    hasMore,
    loadOlder,
    reload: () => load(),
    isGenerating,
    isLoading,
    loadError,
    draftKey,
    setMessagesRef,
    composerEl,
    setComposerEl,
    sendMessage,
    cancelGeneration,
    canRevert,
    revertTo,
    queued,
  };
}

function commitResultIn(
  content: string,
): { commit: string; document: ChatDocumentRef } | null {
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
