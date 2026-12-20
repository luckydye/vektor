import { createEffect, createMemo, For, on, Show } from "solid-js";
import {
  CANVAS_COMMENT_ASSISTANT,
  type CanvasCommentAnchor,
  parseCanvasCommentReference,
} from "#canvas/comments.ts";
import { useMembers } from "#composeables/useMembers.ts";
import { useUserProfile } from "#composeables/useUserProfile.ts";
import { formatRelativeTime } from "#utils/dateFormat.ts";
import { renderMessageMarkdown } from "#utils/markdown.ts";
import { findMemberUser, userDisplayName } from "#utils/userDisplay.ts";
import "#editor/css/mentions.css";
import "./AvatarElement.ts";
import { confirmDialog } from "#composeables/useDialogs.ts";
import { useLocale, useTranslation } from "#composeables/useTranslation.ts";
import { Button } from "./Button.tsx";
import { ChatComposer } from "./ChatComposer.tsx";
import { Icon } from "./Icon.tsx";
import { IconButton } from "./IconButton.tsx";

export interface Comment {
  id: string;
  content: string;
  createdAt: string;
  createdBy: string;
  createdByUser?: {
    image?: string | null;
    name?: string | null;
  } | null;
  reference?: string;
  parentId?: string | null;
  resourceType?: string;
  resourceId?: string;
  replying?: boolean;
}

interface Props {
  spaceId: string;
  documentId: string;
  comments: Comment[];
  activeReference?: string | null;
  isSubmitting?: boolean;
  isDeletingComment?: boolean;
  replying?: boolean;
  onStopReplying?: () => void;
  emptyTitle?: string;
  emptyHint?: string;
  onSubmit?: (payload: { content: string; reference: string | null }) => void;
  onDelete?: (commentId: string) => void;
  onResolve?: () => void;
  onClose?: () => void;
  onHeaderPointerDown?: (event: PointerEvent) => void;
}

export function CommentThread(props: Props) {
  const t = useTranslation();
  const lang = useLocale();

  const { members } = useMembers();
  const currentUser = useUserProfile();

  let commentListRef: HTMLDivElement | undefined;
  const getUser = (comment: Comment) =>
    comment.createdByUser ?? findMemberUser(members(), comment.createdBy);

  const getUserName = (comment: Comment): string =>
    userDisplayName(getUser(comment), comment.createdBy, lang);

  function getRelativeTime(dateString: string) {
    return formatRelativeTime(dateString, lang, { style: "narrow" });
  }

  function handleSubmit(content: string) {
    if (!content.trim()) return;

    props.onSubmit?.({
      content,
      reference: props.activeReference || null,
    });
  }

  async function handleDeleteComment(commentId: string) {
    if (
      await confirmDialog(t("Are you sure you want to delete this comment?"), {
        tone: "danger",
      })
    ) {
      props.onDelete?.(commentId);
    }
  }

  const commentCount = createMemo(() => props.comments.length);
  const firstCommentId = createMemo(() => props.comments[0]?.id);

  function canvasSelection(comment: Comment): CanvasCommentAnchor | null {
    if (comment.createdBy === CANVAS_COMMENT_ASSISTANT) return null;
    if (comment.id !== firstCommentId()) return null;
    const anchor = parseCanvasCommentReference(comment.reference);
    if (!anchor || (!anchor.imageKey && anchor.ids.length === 0)) return null;
    return anchor;
  }

  function selectionLabel(anchor: CanvasCommentAnchor): string {
    const labels = anchor.elements?.map((element) => element.label || element.type) ?? [];
    if (labels.length > 0) {
      return `${labels.slice(0, 3).join(", ")}${labels.length > 3 ? ` +${labels.length - 3}` : ""}`;
    }
    return `${anchor.ids.length} selected`;
  }

  createEffect(
    on(
      commentCount,
      () => {
        if (commentListRef) commentListRef.scrollTop = commentListRef.scrollHeight;
      },
      { defer: true },
    ),
  );

  return (
    <div class="flex h-full max-h-[min(600px,calc(100dvh-1rem))] w-80 flex-col rounded-[18px] border border-neutral-100 bg-background shadow-xl">
      <div
        class="flex items-center justify-between rounded-t-[18px] border-neutral-100 border-b bg-neutral-50/80 px-3 py-1.5 backdrop-blur-sm"
        classList={{
          "cursor-grab select-none active:cursor-grabbing": Boolean(
            props.onHeaderPointerDown,
          ),
        }}
        on:pointerdown={(event: PointerEvent) => {
          if (!props.onHeaderPointerDown) return;
          if ((event.target as HTMLElement).closest("button")) return;
          props.onHeaderPointerDown(event);
        }}
      >
        <div class="flex items-center gap-2">
          <h3 class="font-semibold text-neutral-800 text-size-medium">{t("Thread")}</h3>
          <Show when={props.comments.length > 0}>
            <span class="rounded-full bg-neutral-200/50 px-1.5 py-0.5 font-medium text-neutral-500 text-size-extra-small">
              {props.comments.length}
            </span>
          </Show>
        </div>
        <div class="flex items-center gap-1">
          <Show when={props.comments.length > 0}>
            <IconButton
              class="enabled:active:bg-green-600/20 enabled:hover:bg-green-600/10 enabled:hover:text-green-600"
              icon="confirmation"
              label={t("Resolve thread")}
              onClick={() => props.onResolve?.()}
            />
          </Show>
          <IconButton
            class="-mr-1"
            icon="cancel"
            label={t("Close thread")}
            onClick={() => props.onClose?.()}
          />
        </div>
      </div>

      <div
        ref={commentListRef}
        data-canvas-wheel-scroll
        class="min-h-0 flex-1 space-y-4 overflow-y-auto p-3"
      >
        <Show when={props.comments.length === 0}>
          <div class="flex h-24 flex-col items-center justify-center text-center text-neutral-400">
            <p class="font-medium text-neutral-500 text-size-medium">
              {props.emptyTitle ?? t("No comments yet")}
            </p>
            <p class="text-size-small opacity-75">
              {props.emptyHint ?? t("Start the conversation!")}
            </p>
          </div>
        </Show>

        <For each={props.comments}>
          {(comment) => (
            <div class="group flex gap-2">
              <Show
                when={comment.createdBy === CANVAS_COMMENT_ASSISTANT}
                fallback={
                  <vektor-avatar
                    size="24"
                    attr:user-id={comment.createdBy}
                    prop:user={getUser(comment)}
                    class="mt-0.5 shrink-0"
                  />
                }
              >
                <span class="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-accent-soft text-accent-text">
                  <Icon class="h-3.5 w-3.5" name="agent-chat" />
                </span>
              </Show>

              <div class="min-w-0 flex-1">
                <div class="mb-0.5 flex items-baseline gap-2">
                  <span class="truncate font-semibold text-neutral-900 text-size-small">
                    {getUserName(comment)}
                  </span>
                  <Show when={comment.createdBy === CANVAS_COMMENT_ASSISTANT}>
                    <span class="shrink-0 rounded-full bg-accent-soft px-1.5 py-0.5 font-medium text-accent-text text-ui-xs">
                      {t("AI")}
                    </span>
                  </Show>
                  <span class="whitespace-nowrap text-neutral-400 text-size-extra-small">
                    {getRelativeTime(comment.createdAt)}
                  </span>
                  <Show when={currentUser()?.id === comment.createdBy}>
                    <Button
                      variant="ghost"
                      onClick={() => handleDeleteComment(comment.id)}
                      disabled={props.isDeletingComment}
                      class="ml-auto h-5 w-5 p-0.5 text-neutral-400 opacity-0 transition-opacity hover:text-red-600 group-hover:opacity-100"
                      ariaLabel={t("Delete comment")}
                    >
                      <Icon class="h-3 w-3" name="delete-entry" />
                    </Button>
                  </Show>
                </div>

                <div
                  class="comment-markdown break-words text-neutral-700 text-size-medium leading-relaxed"
                  innerHTML={renderMessageMarkdown(comment.content)}
                />

                <Show when={canvasSelection(comment)}>
                  {(anchor) => (
                    <div class="mt-2 flex items-center gap-2 rounded-md border border-neutral-100 bg-neutral-50/60 p-1.5">
                      <Show when={anchor().imageKey}>
                        <img
                          src={`/api/v1/spaces/${encodeURIComponent(props.spaceId)}/uploads/${anchor().imageKey}`}
                          alt={t("Selected canvas elements")}
                          class="h-10 w-12 shrink-0 rounded bg-neutral-100 object-contain"
                          onError={(event) => {
                            event.currentTarget.style.display = "none";
                          }}
                        />
                      </Show>
                      <div class="min-w-0 text-neutral-500 text-size-extra-small">
                        <div class="font-medium text-neutral-700">{t("Selection")}</div>
                        <div class="truncate">{selectionLabel(anchor())}</div>
                      </div>
                    </div>
                  )}
                </Show>
              </div>
            </div>
          )}
        </For>
      </div>

      <Show when={props.replying}>
        <div
          class="flex shrink-0 items-center gap-2 px-4 pb-2 text-neutral-500 text-size-small"
          role="status"
          aria-live="polite"
        >
          <Icon class="h-3.5 w-3.5 animate-spin" name="spinner" />
          <span>{t("Assistant is replying…")}</span>
          <Show when={props.onStopReplying}>
            <IconButton
              class="ml-auto"
              icon="stop"
              label={t("Stop replying")}
              onClick={() => props.onStopReplying?.()}
            />
          </Show>
        </div>
      </Show>

      <div class="p-5xs" data-canvas-wheel-scroll>
        <ChatComposer
          placeholder={t("Reply…")}
          spaceId={props.spaceId}
          excludeDocumentId={props.documentId}
          submitKey="mod+enter"
          allowAttachments={false}
          compact
          onSubmit={(payload) => handleSubmit(payload.markdown)}
        />
      </div>
    </div>
  );
}
