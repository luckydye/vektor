import { createMemo, createSignal, For, onCleanup, onMount, Show } from "solid-js";
import { Portal } from "solid-js/web";
import type { Comment as ApiComment } from "#api/ApiClient.ts";
import { api } from "#api/client.ts";
import {
  type CanvasCommentAnchor,
  canvasCommentReference,
  parseCanvasCommentReference,
} from "#canvas/comments.ts";
import {
  CommentThread,
  type Comment as ThreadComment,
} from "#components/CommentThread.tsx";
import { Icon } from "#components/Icon.tsx";
import { resolveReferenceSelector, useComments } from "#composeables/useComments.ts";
import { useSync } from "#composeables/useSync.ts";
import { realtimeTopics } from "#realtime/protocol.ts";
import type { CanvasChrome } from "./Canvas.tsx";

interface Props {
  spaceId: string;
  documentId: string;
  chrome: CanvasChrome;
}

const THREAD_WIDTH = 320;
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
  const [cardHeight, setCardHeight] = createSignal(480);
  const [dragPositions, setDragPositions] = createSignal<
    Map<string, { x: number; y: number }>
  >(new Map());
  let suppressClickSelector: string | null = null;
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
  const [localReplying, setLocalReplying] = createSignal<ReadonlySet<string>>(new Set());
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
    () => [realtimeTopics.documentComments(props.documentId)],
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
    return (
      threads().find((thread) => thread.anchor.selector === selector)?.anchor ?? null
    );
  });

  const activeComments = createMemo(() => {
    const selector = activeSelector();
    if (!selector) return [];
    return comments()
      .filter(
        (comment) =>
          comment.reference && resolveReferenceSelector(comment.reference) === selector,
      )
      .map(toThreadComment);
  });

  function anchorWorldPoint(anchor: CanvasCommentAnchor) {
    const dragged = dragPositions().get(anchor.selector);
    if (dragged) return dragged;
    const frame = frameState();
    const bounds = anchor.ids.length > 0 ? frame?.view.elementsBounds(anchor.ids) : null;
    return {
      x: bounds ? bounds.x + bounds.width : anchor.x,
      y: bounds ? bounds.y + 16 : anchor.y,
    };
  }

  function screenPoint(anchor: CanvasCommentAnchor) {
    const frame = frameState();
    const view = frame?.transform ?? { scale: 1, dx: 0, dy: 0 };
    const world = anchorWorldPoint(anchor);
    return {
      x: world.x * view.scale + view.dx,
      y: world.y * view.scale + view.dy,
    };
  }

  function startBubbleDrag(
    thread: { anchor: CanvasCommentAnchor; comments: ApiComment[] },
    event: PointerEvent,
  ) {
    if (event.button !== 0) return;
    event.stopPropagation();
    const target = event.currentTarget as HTMLElement;
    const selector = thread.anchor.selector;
    const startClientX = event.clientX;
    const startClientY = event.clientY;
    const startWorld = anchorWorldPoint(thread.anchor);
    let dragging = false;
    let currentWorld = startWorld;

    const onMove = (moveEvent: PointerEvent) => {
      const dx = moveEvent.clientX - startClientX;
      const dy = moveEvent.clientY - startClientY;
      if (!dragging && Math.hypot(dx, dy) < 4) return;
      dragging = true;
      const scale = frameState()?.transform.scale ?? 1;
      currentWorld = {
        x: startWorld.x + dx / scale,
        y: startWorld.y + dy / scale,
      };
      setDragPositions((prev) => {
        const next = new Map(prev);
        next.set(selector, currentWorld);
        return next;
      });
    };

    const finish = (commit: boolean) => {
      target.removeEventListener("pointermove", onMove);
      target.removeEventListener("pointerup", onUp);
      target.removeEventListener("pointercancel", onCancel);
      try {
        target.releasePointerCapture(event.pointerId);
      } catch {
        // Ignore if capture was already released.
      }
      if (!dragging) return;
      suppressClickSelector = selector;
      setTimeout(() => {
        if (suppressClickSelector === selector) suppressClickSelector = null;
      }, 0);

      if (!commit) {
        setDragPositions((prev) => {
          const next = new Map(prev);
          next.delete(selector);
          return next;
        });
        return;
      }

      const nextAnchor: CanvasCommentAnchor = {
        ...thread.anchor,
        x: Math.round(currentWorld.x),
        y: Math.round(currentWorld.y),
        ids: [],
        bounds: null,
        elements: undefined,
      };
      const nextReference = canvasCommentReference(nextAnchor);
      const commentIds = thread.comments.map((comment) => comment.id);
      if (activeSelector() === selector) {
        setActiveReference(nextReference);
      }
      if (commentIds.length === 0) {
        if (composingReference()) setComposingReference(nextReference);
        setDragPositions((prev) => {
          const next = new Map(prev);
          next.delete(selector);
          return next;
        });
        return;
      }
      void api.comments
        .patch(props.spaceId, props.documentId, {
          commentIds,
          reference: nextReference,
        })
        .finally(() => {
          setDragPositions((prev) => {
            const next = new Map(prev);
            next.delete(selector);
            return next;
          });
        });
    };

    const onUp = () => finish(true);
    const onCancel = () => finish(false);

    target.setPointerCapture(event.pointerId);
    target.addEventListener("pointermove", onMove);
    target.addEventListener("pointerup", onUp);
    target.addEventListener("pointercancel", onCancel);
  }

  const safeBounds = createMemo(() => {
    viewportTick();
    if (!layer) {
      return {
        left: VIEWPORT_MARGIN,
        top: VIEWPORT_MARGIN,
        right: window.innerWidth - VIEWPORT_MARGIN,
        bottom: window.innerHeight - VIEWPORT_MARGIN,
        layerLeft: 0,
        layerTop: 0,
      };
    }
    const rect = layer.getBoundingClientRect();
    const sidebar = document.querySelector<HTMLElement>(".sidebar");
    const sidebarRect = sidebar?.getBoundingClientRect();
    const sidebarRight =
      sidebarRect && sidebarRect.width > 0 && sidebarRect.right > rect.left
        ? sidebarRect.right + VIEWPORT_MARGIN
        : rect.left + VIEWPORT_MARGIN;
    const toolbar = layer.parentElement?.querySelector<HTMLElement>(".canvas-toolbar");
    const toolbarTop = toolbar
      ? toolbar.getBoundingClientRect().top - VIEWPORT_MARGIN
      : rect.bottom - VIEWPORT_MARGIN;
    const propertiesBar = layer.parentElement?.querySelector<HTMLElement>(
      ".canvas-properties-bar",
    );
    const propertiesTop = propertiesBar
      ? propertiesBar.getBoundingClientRect().top - VIEWPORT_MARGIN
      : toolbarTop;
    return {
      left: Math.max(rect.left + VIEWPORT_MARGIN, sidebarRight),
      top: rect.top + VIEWPORT_MARGIN,
      right: rect.right - VIEWPORT_MARGIN,
      bottom: Math.min(rect.bottom - VIEWPORT_MARGIN, toolbarTop, propertiesTop),
      layerLeft: rect.left,
      layerTop: rect.top,
    };
  });

  function threadPosition() {
    viewportTick();
    const anchor = activeAnchor();
    if (!anchor) return null;
    const point = screenPoint(anchor);
    const bounds = safeBounds();
    const anchorX = bounds.layerLeft + point.x;
    const anchorY = bounds.layerTop + point.y;
    const maxLeft = Math.max(bounds.left, bounds.right - THREAD_WIDTH);
    const fitsRight = anchorX + 8 + THREAD_WIDTH <= bounds.right;
    const rawLeft = fitsRight ? anchorX + 8 : anchorX - 8 - THREAD_WIDTH;
    const left = Math.max(bounds.left, Math.min(rawLeft, maxLeft));
    const availableHeight = Math.max(200, bounds.bottom - bounds.top);
    const effectiveHeight = Math.min(cardHeight(), availableHeight);
    const maxTop = Math.max(bounds.top, bounds.bottom - effectiveHeight);
    const top = Math.max(bounds.top, Math.min(anchorY - 16, maxTop));
    return {
      left,
      top,
      maxHeight: availableHeight,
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
      const reference = (event as CustomEvent<{ reference?: string }>).detail?.reference;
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
                data-canvas-wheel-pan
                class="pointer-events-auto absolute flex -translate-y-1/2 cursor-grab items-center gap-1 rounded-full border border-line bg-surface px-2 py-1 shadow-md transition-colors hover:border-accent-line hover:text-accent-text active:cursor-grabbing"
                style={{
                  left: `${point().x + 8}px`,
                  top: `${point().y}px`,
                }}
                aria-label={`${thread.comments.length} comment${thread.comments.length === 1 ? "" : "s"}`}
                onPointerDown={(event) => startBubbleDrag(thread, event)}
                onClick={() => {
                  if (suppressClickSelector === thread.anchor.selector) return;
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
                  ref={(el) => {
                    if (typeof ResizeObserver === "undefined") return;
                    const ro = new ResizeObserver(() => {
                      if (el.offsetHeight > 0) setCardHeight(el.offsetHeight);
                    });
                    ro.observe(el);
                    onCleanup(() => ro.disconnect());
                  }}
                  class="fixed z-20 flex touch-auto select-text flex-col"
                  classList={{
                    "comment-thread-enter-left": cardPosition()?.origin !== "right",
                    "comment-thread-enter": cardPosition()?.origin === "right",
                  }}
                  style={{
                    left: `${cardPosition()?.left ?? 0}px`,
                    top: `${cardPosition()?.top ?? 0}px`,
                    "max-height": `${cardPosition()?.maxHeight ?? 560}px`,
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
                      activeAnchor()?.assistant ? "Ask about this selection" : undefined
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
                    onHeaderPointerDown={(event) => {
                      const anchor = activeAnchor();
                      if (!anchor) return;
                      const thread = threads().find(
                        (item) => item.anchor.selector === anchor.selector,
                      );
                      startBubbleDrag(
                        thread ?? { anchor, comments: [] },
                        event,
                      );
                    }}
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
