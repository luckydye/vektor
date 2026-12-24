import { describeCanvas } from "@vektorapp/canvas/server";
import type { Identity } from "@vektorapp/identity";
import { ResourceType } from "#acl/permissions.ts";
import {
  CANVAS_COMMENT_ASSISTANT,
  CANVAS_COMMENT_SESSION_TITLE,
  type CanvasCommentAnchor,
  type CanvasCommentElement,
  canvasCommentReference,
  parseCanvasCommentReference,
} from "#canvas/comments.ts";
import { authenticateChatCaller } from "#chat/access.ts";
import { cancelChatRound, postChatMessage } from "#chat/turns.ts";
import { invoke } from "#core/client.ts";
import { isSafeUploadPath } from "#core/native/addon.ts";
import type { ChatSessionSource, Comment } from "#core/types.ts";
import { appLogger } from "#observability/logger.ts";
import { readLiveCanvasSnapshot } from "#realtime/canvasStore.ts";
import { sendSyncEvent } from "#realtime/events.ts";
import { realtimeTopics } from "#realtime/protocol.ts";
import type { Services } from "#services/services.ts";

export interface CanvasCommentReply {
  reference: string;
  anchor: CanvasCommentAnchor;
  source: ChatSessionSource;
  jobToken: string;
}

interface ThreadInfo {
  assistant: boolean;
  imageKey: string | null;
  anchor: CanvasCommentAnchor | null;
}

async function threadInfo(
  spaceId: string,
  documentId: string,
  selector: string,
): Promise<ThreadInfo> {
  const comments = await invoke(spaceId, "comments.list", {
    resourceType: ResourceType.DOCUMENT,
    resourceId: documentId,
  });
  let assistant = false;
  let imageKey: string | null = null;
  let anchor: CanvasCommentAnchor | null = null;
  for (const comment of comments) {
    const candidate = parseCanvasCommentReference(comment.reference);
    if (candidate?.selector !== selector) continue;
    anchor ??= candidate;
    assistant ||= candidate.assistant === true;
    if (candidate.imageKey) imageKey = candidate.imageKey;
  }
  return { assistant, imageKey, anchor };
}

export async function prepareCanvasCommentReply(options: {
  services: Services;
  credentials: Parameters<typeof authenticateChatCaller>[1];
  spaceId: string;
  documentId: string;
  anchor: CanvasCommentAnchor;
  userId: string;
}): Promise<CanvasCommentReply | null> {
  const thread = await threadInfo(
    options.spaceId,
    options.documentId,
    options.anchor.selector,
  );
  if (!options.anchor.assistant && !thread.assistant) return null;
  const caller = await authenticateChatCaller(
    options.services,
    options.credentials,
    options.spaceId,
  );
  const anchor: CanvasCommentAnchor = {
    ...(thread.anchor ?? options.anchor),
    ...options.anchor,
    assistant: true,
    bounds: options.anchor.bounds ?? thread.anchor?.bounds ?? null,
    ids: options.anchor.ids.length > 0 ? options.anchor.ids : (thread.anchor?.ids ?? []),
    ...(options.anchor.imageKey || thread.imageKey
      ? { imageKey: options.anchor.imageKey ?? thread.imageKey ?? undefined }
      : {}),
  };
  return {
    anchor,
    reference: canvasCommentReference(anchor),
    source: caller.source,
    jobToken: caller.jobToken,
  };
}

async function authorNames(
  identity: Identity,
  comments: readonly Comment[],
): Promise<Map<string, string>> {
  const ids = [
    ...new Set(
      comments
        .map((comment) => comment.createdBy)
        .filter((id) => id !== CANVAS_COMMENT_ASSISTANT),
    ),
  ];
  const names = new Map<string, string>();
  for (const user of await identity.users.getMany(ids)) names.set(user.id, user.name);
  names.set(CANVAS_COMMENT_ASSISTANT, "Assistant");
  return names;
}

async function enrichSelection(
  spaceId: string,
  documentId: string,
  anchor: CanvasCommentAnchor,
): Promise<CanvasCommentAnchor> {
  if (anchor.ids.length === 0) {
    return anchor;
  }
  try {
    const snapshot = await readLiveCanvasSnapshot(spaceId, documentId);
    const described = (await describeCanvas(snapshot)).elements;
    const byId = new Map(
      described.map((element) => [String(element.id), element] as const),
    );
    const existing = new Map(
      (anchor.elements ?? []).map((element) => [element.id, element] as const),
    );
    const elements: CanvasCommentElement[] = anchor.ids.map((id) => {
      const current = existing.get(id);
      const element = byId.get(id);
      const props =
        element && typeof element === "object"
          ? Object.fromEntries(
              Object.entries(element).filter(
                ([key]) => key !== "id" && key !== "type" && key !== "kind",
              ),
            )
          : undefined;
      if (current) {
        return {
          ...current,
          ...(props && Object.keys(props).length > 0 ? { props } : {}),
        };
      }
      const raw =
        element && typeof element.text === "string"
          ? element.text
          : element && typeof element.title === "string"
            ? element.title
            : element && typeof element.label === "string"
              ? element.label
              : undefined;
      const label = raw?.trim().slice(0, 80) || undefined;
      const isStroke = id.startsWith("stroke-");
      return {
        id,
        type:
          element && typeof element.type === "string"
            ? element.type
            : isStroke
              ? "ink"
              : "element",
        kind: isStroke ? "stroke" : "shape",
        ...(label ? { label } : {}),
        ...(props && Object.keys(props).length > 0 ? { props } : {}),
      };
    });
    return { ...anchor, elements };
  } catch (error) {
    appLogger.warn("Could not describe a canvas selection for a comment reply", {
      error,
      documentId,
    });
    return anchor;
  }
}

function commentContext(
  anchor: CanvasCommentAnchor,
  documentId: string,
  history: string,
): string {
  const bounds = anchor.bounds;
  const selected = anchor.elements
    ?.map((element) => {
      const label = element.label ? `, "${element.label}"` : "";
      const {
        points: _points,
        src: _src,
        ...props
      } = (element.props ?? {}) as Record<string, unknown>;
      const shown =
        Object.keys(props).length > 0
          ? `, props: ${JSON.stringify(props).slice(0, 400)}`
          : "";
      return `- ${element.id} (${element.kind}:${element.type})${label}${shown}`;
    })
    .join("\n");
  const anchorX = Math.round(anchor.x);
  const anchorY = Math.round(anchor.y);
  const hasSelection = anchor.ids.length > 0;
  return [
    `documentId: ${documentId}`,
    bounds
      ? `selection bounds: x=${bounds.x}, y=${bounds.y}, width=${bounds.width}, height=${bounds.height}`
      : `thread anchor point: x=${anchorX}, y=${anchorY}`,
    hasSelection
      ? selected
        ? `selected elements:\n${selected}`
        : `selected element ids: ${anchor.ids.join(", ")}`
      : `No elements selected; thread is pinned at (${anchorX}, ${anchorY}).`,
    anchor.imageKey ? "The attached image is the rendered selection." : null,
    history
      ? `Previous comments in this thread:\n${history}`
      : "This is the first comment in the thread.",
  ]
    .filter((section): section is string => Boolean(section))
    .join("\n\n");
}

export async function replyToCanvasComment(options: {
  services: Services;
  spaceId: string;
  documentId: string;
  reference: string;
  anchor: CanvasCommentAnchor;
  source: ChatSessionSource;
  comment: Comment;
  userId: string;
  jobToken: string;
}): Promise<void> {
  const comments = await invoke(options.spaceId, "comments.list", {
    resourceType: ResourceType.DOCUMENT,
    resourceId: options.documentId,
  });
  const index = comments.findIndex((comment) => comment.id === options.comment.id);
  const earlier = index >= 0 ? comments.slice(0, index) : comments;
  const thread = earlier.filter((comment) => {
    const candidate = parseCanvasCommentReference(comment.reference);
    return candidate?.selector === options.anchor.selector;
  });
  const names = await authorNames(options.services.identity, thread);
  const historyText = thread
    .map(
      (comment) =>
        `${names.get(comment.createdBy) ?? "Someone"}: ${comment.content ?? ""}`,
    )
    .join("\n");
  const history =
    historyText.length > 20_000
      ? historyText.slice(historyText.length - 20_000)
      : historyText;
  const before = await invoke(options.spaceId, "comments.get", {
    id: options.comment.id,
    resourceType: ResourceType.DOCUMENT,
    resourceId: options.documentId,
  });
  if (!before || before.archived) return;
  const anchor = await enrichSelection(
    options.spaceId,
    options.documentId,
    options.anchor,
  );
  const idAliases: Record<string, string> = {};
  const aliasOf = new Map<string, string>();
  anchor.ids.forEach((id, index) => {
    const alias = `sel${index + 1}`;
    idAliases[alias] = id;
    aliasOf.set(id, alias);
  });
  const elementById = new Map(
    (anchor.elements ?? []).map((element) => [element.id, element]),
  );
  const promptElements = anchor.ids.flatMap((id, index) => {
    const element = elementById.get(id);
    return element ? [{ ...element, id: `sel${index + 1}` }] : [];
  });
  const promptAnchor: CanvasCommentAnchor = {
    ...anchor,
    ids: anchor.ids.map((id) => aliasOf.get(id) ?? id),
    ...(promptElements.length > 0 ? { elements: promptElements } : {}),
  };
  const session = await invoke(
    options.spaceId,
    "chat.create",
    {
      session: {
        title: CANVAS_COMMENT_SESSION_TITLE,
        source: options.source,
        visibility: "private",
        access: "editor",
        rolePrompt: null,
        avatar: null,
        node: null,
        nodeAgent: null,
        managedBy: null,
        parentSessionId: null,
        threadRootSeq: null,
      },
    },
    { userId: options.userId },
  );
  const sessionKey = replySessionKey(
    options.spaceId,
    options.documentId,
    options.anchor.selector,
  );
  activeReplySessions.set(sessionKey, session.id);
  const imageKey =
    anchor.imageKey && isSafeUploadPath(anchor.imageKey) ? anchor.imageKey : null;
  const round = await postChatMessage(
    options.services,
    session,
    {
      authorId: options.userId,
      text: options.comment.content ?? "",
      attachments: [],
      imageAttachments: imageKey
        ? [{ key: imageKey, mediaType: "image/png" as const }]
        : [],
      additionalContext: commentContext(promptAnchor, options.documentId, history),
      documentId: options.documentId,
      idAliases,
    },
    options.jobToken,
  );
  await round.promise;
  activeReplySessions.delete(sessionKey);
  if (round.stopped) return;
  if (round.error) throw new Error(round.error);
  const current = await invoke(options.spaceId, "comments.get", {
    id: options.comment.id,
    resourceType: ResourceType.DOCUMENT,
    resourceId: options.documentId,
  });
  if (!current || current.archived) return;
  let lastToolIndex = -1;
  for (let i = round.events.length - 1; i >= 0; i--) {
    const type = round.events[i]?.type;
    if (type === "tool_call" || type === "tool_result") {
      lastToolIndex = i;
      break;
    }
  }
  const finalText = round.events
    .slice(lastToolIndex + 1)
    .flatMap((event) => (event.type === "text" ? [event.text] : []))
    .join("")
    .trim();
  const text =
    finalText ||
    round.events
      .flatMap((event) => (event.type === "text" ? [event.text] : []))
      .join("")
      .trim();
  const comment = await invoke(
    options.spaceId,
    "comments.create",
    {
      resourceType: ResourceType.DOCUMENT,
      resourceId: options.documentId,
      content: text || "Done.",
      parentId: null,
      type: "comment",
      reference: options.reference,
    },
    { userId: CANVAS_COMMENT_ASSISTANT },
  );
  sendSyncEvent(options.spaceId, {
    topic: realtimeTopics.documentComments(options.documentId),
    data: {
      kind: "comment_created",
      commentId: comment.id,
      documentId: options.documentId,
      parentId: null,
      reference: options.reference,
    },
  });
}

const replyQueues = new Map<string, Promise<void>>();
const activeReplies = new Map<string, number>();
const activeReplySessions = new Map<string, string>();

function replySessionKey(spaceId: string, documentId: string, selector: string): string {
  return `${spaceId}:${documentId}:${selector}`;
}

/** Whether an AI reply for a canvas comment thread is still running. */
export function canvasCommentReplyPending(
  spaceId: string,
  documentId: string,
  selector: string,
): boolean {
  return (activeReplies.get(replySessionKey(spaceId, documentId, selector)) ?? 0) > 0;
}

/** Stop the AI reply that is running for a canvas comment thread. */
export function stopCanvasCommentReply(
  spaceId: string,
  documentId: string,
  selector: string,
): boolean {
  const sessionId = activeReplySessions.get(
    replySessionKey(spaceId, documentId, selector),
  );
  if (!sessionId) return false;
  cancelChatRound(spaceId, sessionId);
  return true;
}

/** Drops the replies a space had running, for when what ran them is gone. */
export function forgetCanvasCommentReplies(spaceId: string): void {
  for (const replies of [replyQueues, activeReplies, activeReplySessions]) {
    for (const key of replies.keys()) {
      if (key.startsWith(`${spaceId}:`)) replies.delete(key);
    }
  }
}

export function queueCanvasCommentReply(
  thread: { spaceId: string; documentId: string; selector: string },
  task: () => Promise<void>,
): Promise<void> {
  const key = replySessionKey(thread.spaceId, thread.documentId, thread.selector);
  const previous = replyQueues.get(key) ?? Promise.resolve();
  const next = previous.then(task, task);
  const tracked = next.catch(() => undefined);
  activeReplies.set(key, (activeReplies.get(key) ?? 0) + 1);
  replyQueues.set(key, tracked);
  void tracked.finally(() => {
    const remaining = (activeReplies.get(key) ?? 1) - 1;
    if (remaining > 0) activeReplies.set(key, remaining);
    else activeReplies.delete(key);
    if (replyQueues.get(key) === tracked) replyQueues.delete(key);
  });
  return next;
}

export function logCanvasCommentReplyFailure(
  error: unknown,
  spaceId: string,
  documentId: string,
): void {
  appLogger.error("Canvas comment reply failed", { error, spaceId, documentId });
}
