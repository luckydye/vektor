import { For, Show, createMemo, createSignal, onCleanup, onMount } from "solid-js";
import { Portal } from "solid-js/web";
import type { Comment as ApiComment } from "#api/ApiClient.ts";
import type { CanvasChrome } from "#canvas/ui/Canvas.tsx";
import {
  type CanvasCommentAnchor,
  parseCanvasCommentReference,
} from "#canvas/comments.ts";
import {
  CommentThread,
  type Comment as ThreadComment,
} from "#components/CommentThread.tsx";
import { Icon } from "#components/Icon.tsx";
import {
  resolveReferenceSelector,
  useComments,
} from "#composeables/useComments.ts";
import { useSync } from "#composeables/useSync.ts";
import { realtimeTopics } from "#realtime/protocol.ts";

interface Props {
  spaceId: string;
  documentId: string;
  chrome: CanvasChrome;
}

const THREAD_WIDTH = 320;
const THREAD_GAP = 12;
const VIEWPORT_MARGIN = 8;

function toThreadComment(comment: ApiComment): ThreadComment {
  return {
    id: comment.id,
    content: comment.content,
    createdAt:
      typeof comment.createdAt === "string"
        ? comment.createdAt
        : comment.createdAt.toISOString(),
    createdBy: comment.createdBy,
    createdByUser: comment.createdByUser,
    reference: comment.reference ?? undefined,
    parentId: comment.parentId ?? undefined,
    replying: comment.replying,
  };
}

export function CanvasComments(props: Props) {
  const {
    comments,
    submitComment,
    deleteComment,
    resolveThread,
    refetch,
    stopReply,
    isSubmitting,
    isDeletingComment,
  } = useComments({
    spaceId: () => props.spaceId,
    documentId: () => props.documentId,
  });

  const [activeReference, setActiveReference] = createSignal<string | null>(null);
  const [composingReference, setComposingReference] = createSignal<string | null>(null);
  const [viewportTick, setViewportTick] = createSignal(0);
  let layer: HTMLDivElement | undefined;

  const frameState = props.chrome.frame(() => {
    const view = props.chrome.view();
    return view ? { view, transform: view.transform() } : null;
  });
  const viewport = () => props.chrome.view()?.viewportElement() ?? null;

  const [replyingCounts, setReplyingCounts] = createSignal<ReadonlyMap<string, number>>(
    new Map(),
  );
  const replyTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const [localReplying, setLocalReplying] = createSignal<ReadonlySet<string>>(
    new Set(),
  );
  const localReplyTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const [stoppedReplies, setStoppedReplies] = createSignal<ReadonlySet<string>>(
    new Set(),
  );
  const stoppedReplyTimers = new Map<string, ReturnType<typeof setTimeout>>();

  function markStopped(selector: string, active: boolean) {
    const existing = stoppedReplyTimers.get(selector);
    if (existing) clearTimeout(existing);
    stoppedReplyTimers.delete(selector);
    setStoppedReplies((current) => {
      if (current.has(selector) === active) return current;
      const next = new Set(current);
      if (active) next.add(selector);
      else next.delete(selector);
      return next;
    });
    if (active) {
      stoppedReplyTimers.set(
        selector,
        setTimeout(() => markStopped(selector, false), 15_000),
      );
    }
  }

  function markLocalReplying(selector: string, active: boolean) {
    const existing = localReplyTimers.get(selector);
    if (existing) clearTimeout(existing);
    localReplyTimers.delete(selector);
    setLocalReplying((current) => {
      if (current.has(selector) === active) return current;
      const next = new Set(current);
      if (active) next.add(selector);
      else next.delete(selector);
      return next;
    });
    if (active) {
      localReplyTimers.set(
        selector,
        setTimeout(() => markLocalReplying(selector, false), 60_000),
      );
    }
  }

  function clearReplyTimer(selector: string) {
    const existing = replyTimers.get(selector);
    if (existing) clearTimeout(existing);
    replyTimers.delete(selector);
  }

  function markReplying(selector: string, delta: 1 | -1) {
    clearReplyTimer(selector);
    const current = replyingCounts().get(selector) ?? 0;
    const nextCount = Math.max(0, current + delta);
    setReplyingCounts((counts) => {
      const next = new Map(counts);
      if (nextCount === 0) next.delete(selector);
      else next.set(selector, nextCount);
      return next;
    });
    if (nextCount > 0) {
      replyTimers.set(
        selector,
        setTimeout(() => {
          replyTimers.delete(selector);
          setReplyingCounts((counts) => {
            if (!counts.has(selector)) return counts;
            const next = new Map(counts);
            next.delete(selector);
            return next;
          });
        }, 5 * 60_000),
      );
    }
  }

  useSync(
    () => props.spaceId,
    () => [realtimeTopics.document(props.documentId)],
    (_, event) => {
      for (const topicEvent of event.events) {
        const data = topicEvent.data as
          | { kind?: unknown; selector?: unknown; state?: unknown }
          | undefined;
        if (data?.kind !== "comment_ai" || typeof data.selector !== "string") continue;
        if (data.state === "started") {
          markStopped(data.selector, false);
          markReplying(data.selector, 1);
        } else if (data.state === "finished") {
          markStopped(data.selector, false);
          markReplying(data.selector, -1);
          markLocalReplying(data.selector, false);
          void refetch();
        }
      }
    },
  );

  onCleanup(() => {
    for (const timer of replyTimers.values()) clearTimeout(timer);
    replyTimers.clear();
    for (const timer of localReplyTimers.values()) clearTimeout(timer);
    localReplyTimers.clear();
    for (const timer of stoppedReplyTimers.values()) clearTimeout(timer);
    stoppedReplyTimers.clear();
  });

  const threads = createMemo(() => {
    const bySelector = new Map<
      string,
      { anchor: CanvasCommentAnchor; comments: ApiComment[] }
    >();
    for (const comment of comments()) {
      const anchor = parseCanvasCommentReference(comment.reference);
      if (!anchor) continue;
      const thread = bySelector.get(anchor.selector);
      if (thread) {
        thread.comments.push(comment);
        thread.anchor = {
          ...anchor,
          assistant: thread.anchor.assistant || anchor.assistant,
        };
      } else {
        bySelector.set(anchor.selector, { anchor, comments: [comment] });
      }
    }
    return [...bySelector.values()];
  });

  const activeSelector = createMemo(() => {
    const reference = composingReference() ?? activeReference();
    return reference ? resolveReferenceSelector(reference) : null;
  });

  const activeAnchor = createMemo(() => {
    const composing = parseCanvasCommentReference(composingReference());
    if (composing) return composing;
    const selector = activeSelector();
    return threads().find((thread) => thread.anchor.selector === selector)?.anchor ?? null;
  });

  const activeComments = createMemo(() => {
    const selector = activeSelector();
    if (!selector) return [];
    return comments()
      .filter(
        (comment) =>
          comment.reference &&
          resolveReferenceSelector(comment.reference) === selector,
      )
      .map(toThreadComment);
  });

  function screenPoint(anchor: CanvasCommentAnchor) {
    const frame = frameState();
    const view = frame?.transform ?? { scale: 1, dx: 0, dy: 0 };
    const bounds =
      anchor.ids.length > 0 ? frame?.view.elementsBounds(anchor.ids) : null;
    const worldX = bounds ? bounds.x + bounds.width : anchor.x;
    const worldY = bounds ? bounds.y + 16 : anchor.y;
    return {
      x: worldX * view.scale + view.dx,
      y: worldY * view.scale + view.dy,
    };
  }

  const bubbleElements = new Map<string, HTMLElement>();

  /** Size of the active thread's bubble, which is constant in screen pixels. */
  function bubbleSize() {
    const selector = activeSelector();
    const element = selector ? bubbleElements.get(selector) : undefined;
    if (!element?.isConnected) return { width: 0, height: 0 };
    const rect = element.getBoundingClientRect();
    return { width: rect.width, height: rect.height };
  }

  const layerOffset = createMemo(() => {
    viewportTick();
    if (!layer) return { left: 0, top: 0 };
    const rect = layer.getBoundingClientRect();
    return { left: rect.left, top: rect.top };
  });

  function threadPosition() {
    viewportTick();
    const anchor = activeAnchor();
    if (!anchor) return null;
    const point = screenPoint(anchor);
    const offset = layerOffset();
    const size = bubbleSize();
    const bubbleLeft = offset.left + point.x + 8;
    const bubbleRight = bubbleLeft + size.width;
    const bubbleTop = offset.top + point.y - size.height / 2;
    const fitsRight =
      bubbleRight + THREAD_GAP + THREAD_WIDTH <=
      window.innerWidth - VIEWPORT_MARGIN;
    return {
      left: fitsRight
        ? bubbleRight + THREAD_GAP
        : Math.max(VIEWPORT_MARGIN, bubbleLeft - THREAD_GAP - THREAD_WIDTH),
      top: Math.max(
        VIEWPORT_MARGIN,
        Math.min(bubbleTop, window.innerHeight - 620),
      ),
      origin: fitsRight ? "left" : "right",
    };
  }

  const cardPosition = createMemo(threadPosition);

  function close() {
    setActiveReference(null);
    setComposingReference(null);
  }

  async function submit(content: string) {
    const reference = composingReference() ?? activeReference();
    if (!reference) return;
    const anchor = parseCanvasCommentReference(reference);
    if (anchor?.assistant) {
      markStopped(anchor.selector, false);
      markLocalReplying(anchor.selector, true);
    }
    try {
      await submitComment(content, reference);
      setComposingReference(null);
    } catch (error) {
      if (anchor?.assistant) markLocalReplying(anchor.selector, false);
      throw error;
    }
  }

  function stopReplying() {
    const selector = activeSelector();
    if (!selector) return;
    markStopped(selector, true);
    markLocalReplying(selector, false);
    markReplying(selector, -1);
    void stopReply(selector)
      .then((result) => {
        if (!result.stopped) markStopped(selector, false);
        void refetch();
      })
      .catch(() => markStopped(selector, false));
  }

  async function resolve() {
    const selector = activeSelector();
    if (!selector) return;
    close();
    await resolveThread(selector);
  }

  onMount(() => {
    const handleCreate = (event: Event) => {
      const reference = (event as CustomEvent<{ reference?: string }>).detail
        ?.reference;
      if (!reference || !parseCanvasCommentReference(reference)) return;
      setComposingReference(reference);
      setActiveReference(reference);
    };
    const handleResize = () => setViewportTick((tick) => tick + 1);
    const observer =
      layer && typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(handleResize)
        : undefined;
    if (layer && observer) observer.observe(layer);
    window.addEventListener("canvas-comment:create", handleCreate);
    window.addEventListener("resize", handleResize);
    onCleanup(() => {
      observer?.disconnect();
      window.removeEventListener("canvas-comment:create", handleCreate);
      window.removeEventListener("resize", handleResize);
    });
  });

  return (
    <>
      <div ref={layer} class="pointer-events-none absolute inset-0 z-[6]">
        <For each={threads()}>
          {(thread) => {
            const point = () => screenPoint(thread.anchor);
            return (
              <button
                type="button"
                ref={(element) => bubbleElements.set(thread.anchor.selector, element)}
                class="pointer-events-auto absolute flex -translate-y-1/2 items-center gap-1 rounded-full border border-line bg-surface px-2 py-1 shadow-md transition-colors hover:border-accent-line hover:text-accent-text"
                style={{
                  left: `${point().x + 8}px`,
                  top: `${point().y}px`,
                }}
                aria-label={`${thread.comments.length} comment${thread.comments.length === 1 ? "" : "s"}`}
                onClick={() => {
                  setComposingReference(null);
                  setActiveReference(
                    thread.comments[thread.comments.length - 1]?.reference ?? null,
                  );
                }}
              >
                <Show
                  when={thread.anchor.assistant}
                  fallback={<Icon class="h-3.5 w-3.5" name="comment" />}
                >
                  <svg
                    class="h-3.5 w-3.5 text-accent-text"
                    viewBox="0 0 24 24"
                    aria-hidden="true"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="1.6"
                    stroke-linecap="round"
                    stroke-linejoin="round"
                  >
                    <path d="M20.5 11.5a8.2 8.2 0 0 1-8.5 8.2 9.7 9.7 0 0 1-3.2-.6L3.5 21l1.8-4.6a8 8 0 0 1-1.3-4.9A8.2 8.2 0 0 1 12.5 3.3a8.2 8.2 0 0 1 8 8.2Z" />
                    <path d="M12 7.8 13 10.3 15.5 11.3 13 12.3 12 14.8 11 12.3 8.5 11.3 11 10.3 12 7.8Z" />
                  </svg>
                </Show>
                <span class="font-semibold text-ui-xs">{thread.comments.length}</span>
              </button>
            );
          }}
        </For>
      </div>

      <Show when={activeAnchor() ? activeSelector() : null} keyed>
        {(selector) => (
          <Show when={viewport()}>
            {(mount) => (
              <Portal mount={mount()}>
                <div
                  class="fixed z-50 touch-auto select-text"
                  classList={{
                    "comment-thread-enter-left": cardPosition()?.origin !== "right",
                    "comment-thread-enter": cardPosition()?.origin === "right",
                  }}
                  style={{
                    left: `${cardPosition()?.left ?? 0}px`,
                    top: `${cardPosition()?.top ?? 0}px`,
                  }}
                  on:pointerdown={(event: PointerEvent) => {
                    if (event.button === 0) event.stopPropagation();
                  }}
                  on:contextmenu={(event: MouseEvent) => event.stopPropagation()}
                >
                  <CommentThread
                    spaceId={props.spaceId}
                    documentId={props.documentId}
                    comments={activeComments()}
                    activeReference={selector}
                    isSubmitting={isSubmitting()}
                    isDeletingComment={isDeletingComment()}
                    replying={
                      !stoppedReplies().has(selector) &&
                      (localReplying().has(selector) ||
                        (replyingCounts().get(selector) ?? 0) > 0 ||
                        activeComments().some((comment) => comment.replying))
                    }
                    onStopReplying={stopReplying}
                    emptyTitle={
                      activeAnchor()?.assistant
                        ? "Ask about this selection"
                        : undefined
                    }
                    emptyHint={
                      activeAnchor()?.assistant
                        ? "The assistant sees the selection and replies here."
                        : undefined
                    }
                    onSubmit={(payload) => void submit(payload.content)}
                    onDelete={(id) => void deleteComment(id)}
                    onResolve={() => void resolve()}
                    onClose={close}
                  />
                </div>
              </Portal>
            )}
          </Show>
        )}
      </Show>
    </>
  );
}
