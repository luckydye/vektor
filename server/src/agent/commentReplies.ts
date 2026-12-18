import { inArray } from "drizzle-orm";
import { authenticateChatCaller } from "#acl/guards.ts";
import { ResourceType } from "#acl/permissions.ts";
import { postChatMessage, cancelChatRound } from "#agent/chatTurns.ts";
import { describeCanvas } from "#canvas/agent/format.ts";
import type { StoredSnapshot } from "#canvas/agent/model.ts";
import {
  CANVAS_COMMENT_ASSISTANT,
  CANVAS_COMMENT_SESSION_TITLE,
  type CanvasCommentAnchor,
  type CanvasCommentElement,
  canvasCommentReference,
  parseCanvasCommentReference,
} from "#canvas/comments.ts";
import { serverFonts } from "#canvas/raster/text.ts";
import { getAuthDb } from "#db/client/db.ts";
import { many } from "#db/client/query.ts";
import { user as userTable } from "#db/schema/auth.ts";
import { readCanvasSnapshot } from "#db/space/canvasSnapshot.ts";
import {
  createComment,
  getComment,
  listComments,
  type Comment,
} from "#db/space/comments.ts";
import { createChatSession } from "#db/space/chatSessions.ts";
import { isSafeUploadPath } from "#files/uploads.ts";
import { appLogger } from "#observability/logger.ts";
import type { Platform } from "#platform/platform.ts";
import { sendSyncEvent } from "#realtime/events.ts";
import { realtimeTopics } from "#realtime/protocol.ts";

export interface CanvasCommentReply {
  reference: string;
  anchor: CanvasCommentAnchor;
  source: Parameters<typeof createChatSession>[1]["source"];
  jobToken: string;
}

interface ThreadInfo {
  assistant: boolean;
  imageKey: string | null;
  anchor: CanvasCommentAnchor | null;
}

async function threadInfo(
  platform: Platform,
  spaceId: string,
  documentId: string,
  selector: string,
): Promise<ThreadInfo> {
  const comments = await listComments(
    { platform, spaceId },
    ResourceType.DOCUMENT,
    documentId,
  );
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
  platform: Platform;
  credentials: Parameters<typeof authenticateChatCaller>[1];
  spaceId: string;
  documentId: string;
  anchor: CanvasCommentAnchor;
  userId: string;
}): Promise<CanvasCommentReply | null> {
  const thread = await threadInfo(
    options.platform,
    options.spaceId,
    options.documentId,
    options.anchor.selector,
  );
  if (!options.anchor.assistant && !thread.assistant) return null;
  const caller = await authenticateChatCaller(
    options.platform,
    options.credentials,
    options.spaceId,
  );
  const anchor: CanvasCommentAnchor = {
    ...(thread.anchor ?? options.anchor),
    ...options.anchor,
    assistant: true,
    bounds: options.anchor.bounds ?? thread.anchor?.bounds ?? null,
    ids:
      options.anchor.ids.length > 0 ? options.anchor.ids : (thread.anchor?.ids ?? []),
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
  platform: Platform,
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
  if (ids.length > 0) {
    const users = await many(
      getAuthDb(platform)
        .select({ id: userTable.id, name: userTable.name })
        .from(userTable)
        .where(inArray(userTable.id, ids)),
    );
    for (const user of users) names.set(user.id, user.name);
  }
  names.set(CANVAS_COMMENT_ASSISTANT, "Assistant");
  return names;
}

async function enrichSelection(
  store: { platform: Platform; spaceId: string },
  documentId: string,
  anchor: CanvasCommentAnchor,
): Promise<CanvasCommentAnchor> {
  if (anchor.ids.length === 0) {
    return anchor;
  }
  try {
    const snapshot = (await readCanvasSnapshot(
      store,
      documentId,
    )) as unknown as StoredSnapshot;
    const described = describeCanvas(snapshot, await serverFonts()).elements;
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
        return { ...current, ...(props && Object.keys(props).length > 0 ? { props } : {}) };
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
      const { points: _points, ...props } = (element.props ?? {}) as Record<
        string,
        unknown
      >;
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
    "You are replying in a comment thread attached to a canvas document.",
    `documentId: ${documentId}`,
    bounds
      ? `selection bounds: x=${bounds.x}, y=${bounds.y}, width=${bounds.width}, height=${bounds.height}`
      : `thread anchor point: x=${anchorX}, y=${anchorY}`,
    hasSelection
      ? selected
        ? `selected elements:\n${selected}`
        : `selected element ids: ${anchor.ids.join(", ")}`
      : `The thread is pinned to the canvas at (${anchorX}, ${anchorY}) with no elements selected. Words like "here" refer to this exact point. When creating new elements (shapes, text, ink, etc.), place them at or around (${anchorX}, ${anchorY}) in world coordinates — do not place them at (0, 0) or elsewhere on the canvas.`,
    ...(hasSelection
      ? [
          "The comment is about this selection; words like \"this\", \"these\", or \"it\" refer to exactly these elements.",
          "Apply the instruction to the selected elements; do not ask which one is meant.",
        ]
      : []),
    "Act on the comment immediately. Do not ask for confirmation before changing the canvas; the comment itself is the instruction.",
    "Deleting canvas elements is a normal canvas edit; do not warn that it is destructive or irreversible.",
    "To change elements, use edit_canvas with {\"op\":\"patch\", ...fields}. Use the flat fields shown in the selection context (text, fill, stroke, strokeWidth, fontSize, align, x, y, w, h, …); stored frame/style/data props are also accepted. " +
      "Patch, delete, align, distribute, front and back apply to all selected elements when id/ids are omitted, or to specific elements when you pass their id/ids (e.g. \"sel1\", \"sel2\"). " +
      "When rearranging or inspecting overlapping elements (such as images or pages), spread them into a non-overlapping grid in a known order (e.g. sel1, sel2, …) in one edit_canvas call, inspect the preview to read each one, and then place them in the final layout in a single edit_canvas call. " +
      "To create something new, use an add operation (type \"ink\" for ink). Never delete, archive, or replace the document itself.",
    anchor.imageKey
      ? "The attached image is the rendered selection."
      : bounds
        ? "Call view_canvas with the bounds above if you need to see the area."
        : "Call view_canvas around the anchor point if you need to see the area.",
    history
      ? `Previous comments in this thread:\n${history}`
      : "This is the first comment in the thread.",
    "Reply with one concise comment. If the canvas should change, use edit_canvas and only touch the selected elements unless the comment asks for more. Do not write a chat-style preamble.",
  ].join("\n\n");
}

export async function replyToCanvasComment(options: {
  platform: Platform;
  spaceId: string;
  documentId: string;
  reference: string;
  anchor: CanvasCommentAnchor;
  source: Parameters<typeof createChatSession>[1]["source"];
  comment: Comment;
  userId: string;
  jobToken: string;
}): Promise<void> {
  const store = { platform: options.platform, spaceId: options.spaceId };
  const comments = await listComments(store, ResourceType.DOCUMENT, options.documentId);
  const index = comments.findIndex((comment) => comment.id === options.comment.id);
  const earlier = index >= 0 ? comments.slice(0, index) : comments;
  const thread = earlier.filter((comment) => {
    const candidate = parseCanvasCommentReference(comment.reference);
    return candidate?.selector === options.anchor.selector;
  });
  const names = await authorNames(options.platform, thread);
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
  const before = await getComment(store, options.comment.id, {
    type: ResourceType.DOCUMENT,
    id: options.documentId,
  });
  if (!before || before.archived) return;
  const anchor = await enrichSelection(store, options.documentId, options.anchor);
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
  const session = await createChatSession(store, {
    title: CANVAS_COMMENT_SESSION_TITLE,
    createdBy: options.userId,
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
  });
  const sessionKey = replySessionKey(
    options.spaceId,
    options.documentId,
    options.anchor.selector,
  );
  activeReplySessions.set(sessionKey, session.id);
  const imageKey =
    anchor.imageKey && isSafeUploadPath(anchor.imageKey) ? anchor.imageKey : null;
  const round = await postChatMessage(
    options.platform,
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
  const current = await getComment(store, options.comment.id, {
    type: ResourceType.DOCUMENT,
    id: options.documentId,
  });
  if (!current || current.archived) return;
  const text = round.events
    .flatMap((event) => (event.type === "text" ? [event.text] : []))
    .join("")
    .trim();
  const comment = await createComment(
    store,
    ResourceType.DOCUMENT,
    options.documentId,
    text || "Done.",
    CANVAS_COMMENT_ASSISTANT,
    null,
    "comment",
    options.reference,
  );
  sendSyncEvent(options.spaceId, {
    topic: realtimeTopics.document(options.documentId),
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
  documentId: string,
  selector: string,
): boolean {
  return (activeReplies.get(`${documentId}:${selector}`) ?? 0) > 0;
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

export function queueCanvasCommentReply(
  key: string,
  task: () => Promise<void>,
): Promise<void> {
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
