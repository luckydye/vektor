import "@atrium-ui/elements/lightbox";
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  Index,
  type JSX,
  onCleanup,
  onMount,
  Show,
} from "solid-js";
import type { AIChatMessage, ChatDocumentRef } from "#api/client.ts";
import type { ChatAuthor } from "#composeables/useBotChannels.ts";
import type { ChatConnections } from "#composeables/useChatConnections.ts";
import type { RoleChange, RoleProposalStatus } from "#composeables/useChatSession.ts";
import { useLightboxNavigation } from "#composeables/useLightboxNavigation.ts";
import { useLocale } from "#composeables/useTranslation.ts";
import { highlightStaticCodeBlocks } from "#editor/prism.ts";
import { withTransformParams } from "#files/transformUrl.ts";
import { formatDate, formatTime } from "#utils/dateFormat.ts";
import { renderMessageMarkdown } from "#utils/markdown.ts";
import { splitMessageSegments } from "#utils/uiMarkup.ts";
import { formatFileSize } from "#utils/utils.ts";
import { ApprovalCard } from "./ApprovalCard.tsx";
import { ChatUiBlock } from "./ChatUiBlock.tsx";
import { ConnectCard } from "./ConnectCard.tsx";
import { ContextMenu, type ContextMenuHandle } from "./ContextMenu.tsx";
import { ContextMenuItem } from "./ContextMenuItem.tsx";
import { Icon, type IconName } from "./Icon.tsx";
import { IconButton } from "./IconButton.tsx";
import { LightboxControls } from "./LightboxControls.tsx";
import "./AvatarElement.ts";

import type { AIChatMessagesHandle } from "#composeables/useChatSession.ts";

export type { AIChatMessagesHandle };

interface Props {
  messages: AIChatMessage[];
  isGenerating: boolean;
  /** What the bot is doing right now, shown below the last message. */
  status?: string;
  onStop?: () => void;
  loading?: boolean;
  error?: string | null;
  onRetry?: () => void;
  sessionStartedAt: number | null;
  ref?: (handle: AIChatMessagesHandle) => void;
  emptyTitle: string;
  emptyHint: string;
  authorOf?: (authorId: string) => ChatAuthor | undefined;
  /** Others read and write here too, so every message names its sender. */
  shared?: boolean;
  bot?: { name: string; avatar: string | null };
  threadOf?: (seq: number) => { messageCount?: number } | undefined;
  onOpenThread?: (seq: number) => void;
  /** Set where messages take no new threads, but may have some. */
  existingThreadsOnly?: boolean;
  onOpenAgentThread?: (threadId: string) => void;
  isThreadRunning?: (threadId: string) => boolean;
  canRevert?: (message: AIChatMessage) => boolean;
  onRevert?: (seq: number) => void;
  documentHref?: (document: ChatDocumentRef) => string;
  onOpenDocument?: (document: ChatDocumentRef) => void;
  onLoadOlder?: () => Promise<void>;
  roleProposals?: RoleProposals;
  onDecideApproval?: (id: string, approved: boolean) => Promise<void>;
  connections?: ChatConnections;
}

function attachmentPreviewUrl(attachment: { url: string }): string {
  return withTransformParams(attachment.url, { w: 640, format: "webp" });
}

function formatSessionStartTime(timestamp: number | null, lang: string): string {
  return timestamp === null ? "" : formatTime(timestamp, lang);
}

function parseToolArguments(content: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(content) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Tool arguments must be object");
    }
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function parseToolResultContent(content: string): unknown {
  try {
    return JSON.parse(content) as unknown;
  } catch {
    return content;
  }
}

function getBashCommandFromToolCallMessage(message: AIChatMessage): string | null {
  if (message.toolName !== "bash" || message.toolPhase !== "call") {
    return null;
  }
  const args = parseToolArguments(message.content);
  const command = args?.command;
  return typeof command === "string" && command.trim() ? command : null;
}

function findBashCommandForResultMessage(
  message: AIChatMessage,
  messages: readonly AIChatMessage[],
): string | null {
  if (message.toolName !== "bash" || message.toolPhase !== "result") {
    return null;
  }
  const toolCallId = message.toolCallId;
  if (!toolCallId) {
    return null;
  }
  const toolCallMessage = messages.find(
    (candidate) =>
      candidate.toolCallId === toolCallId &&
      candidate.toolName === "bash" &&
      candidate.toolPhase === "call",
  );
  return toolCallMessage ? getBashCommandFromToolCallMessage(toolCallMessage) : null;
}

function formatBashResultPreview(
  message: AIChatMessage,
  result: unknown,
  messages: readonly AIChatMessage[],
): string {
  const output =
    typeof result === "string"
      ? result.trim() || "(no output)"
      : formatValuePreview(result);
  const command = findBashCommandForResultMessage(message, messages);
  if (!command) {
    return output;
  }
  return `$ ${command}\n\n${output}`;
}

function formatValuePreview(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return JSON.stringify(value, null, 2);
}

function summarizeDocumentLikeResult(value: unknown): string | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  const properties = record.properties as Record<string, unknown> | undefined;
  const title =
    typeof properties?.title === "string"
      ? properties.title
      : typeof record.slug === "string"
        ? record.slug
        : null;
  const id = typeof record.id === "string" ? record.id : null;
  const type = typeof record.type === "string" ? record.type : null;
  const parts = [title, id ? `id: ${id}` : null, type ? `type: ${type}` : null].filter(
    Boolean,
  );
  if (parts.length === 0) {
    return null;
  }
  return parts.join("\n");
}

function summarizeCollectionResult(value: unknown): string | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  for (const key of ["documents", "results", "items"]) {
    const items = record[key];
    if (!Array.isArray(items)) continue;
    const lines = items.slice(0, 5).map((item, index) => {
      const summary = summarizeDocumentLikeResult(item);
      return summary
        ? `${index + 1}. ${summary.replace(/\n/g, " · ")}`
        : `${index + 1}. ${formatValuePreview(item)}`;
    });
    const extra =
      items.length > lines.length ? `\n+${items.length - lines.length} more` : "";
    return lines.join("\n") + extra;
  }
  return null;
}

function formatToolPreview(
  message: AIChatMessage,
  messages: readonly AIChatMessage[],
): string {
  if (message.toolPhase === "call") {
    const args = parseToolArguments(message.content);
    if (!args) {
      return message.content;
    }

    if (message.toolName === "bash") {
      const command = args.command;
      if (typeof command === "string" && command.trim()) {
        return command;
      }
    }

    const previewEntries = Object.entries(args)
      .filter(([, value]) => value !== undefined)
      .slice(0, 4)
      .map(([key, value]) => {
        if (typeof value === "string") {
          return `${key}: ${value}`;
        }
        return `${key}: ${JSON.stringify(value)}`;
      });

    if (previewEntries.length === 0) {
      return message.toolName ? `${message.toolName}()` : message.content;
    }

    return previewEntries.join("\n");
  }

  const result = parseToolResultContent(message.content);

  if (message.toolName === "bash") {
    return formatBashResultPreview(message, result, messages);
  }

  if (message.toolName === "get_document") {
    const summary = summarizeDocumentLikeResult(result);
    if (summary) {
      const record = result as Record<string, unknown>;
      const body =
        typeof record.content === "string"
          ? `\n\n${record.content.slice(0, 1200)}${record.content.length > 1200 ? "\n…" : ""}`
          : "";
      return summary + body;
    }
  }

  if (message.toolName === "search_documents") {
    const summary = summarizeCollectionResult(result);
    if (summary) {
      return summary;
    }
  }

  if (message.toolName === "upload_artifact") {
    if (result && typeof result === "object" && !Array.isArray(result)) {
      const record = result as Record<string, unknown>;
      const parts = [
        typeof record.key === "string" ? `key: ${record.key}` : null,
        typeof record.url === "string" ? `url: ${record.url}` : null,
      ].filter(Boolean);
      if (parts.length > 0) {
        return parts.join("\n");
      }
    }
  }

  if (typeof result === "string") {
    return result;
  }

  const collectionSummary = summarizeCollectionResult(result);
  if (collectionSummary) {
    return collectionSummary;
  }
  const itemSummary = summarizeDocumentLikeResult(result);
  if (itemSummary) {
    return itemSummary;
  }
  return formatValuePreview(result);
}

export function formatCollapsedToolInput(
  message: AIChatMessage,
  messages: readonly AIChatMessage[],
): string {
  if (message.toolPhase !== "call") return "";
  const preview = formatToolPreview(message, messages).replace(/\s+/g, " ").trim();
  return preview.length > 120 ? `${preview.slice(0, 119)}…` : preview;
}

function getToolMessageKey(message: AIChatMessage, index: number): string {
  return message.toolCallId
    ? `${message.toolCallId}:${message.toolPhase ?? "unknown"}`
    : `tool:${index}:${message.timestamp}`;
}

type TurnTrace = {
  key: string;
  agent: string | undefined;
  items: Array<{ message: AIChatMessage; key: string }>;
};

/** Contiguous thinking and tool work the bot did before replying, as one trace. */
function groupTurnTraces(
  messages: readonly AIChatMessage[],
): Map<AIChatMessage, TurnTrace> {
  const traces = new Map<AIChatMessage, TurnTrace>();
  let trace: TurnTrace | null = null;
  for (const [index, message] of messages.entries()) {
    const settledThought = message.role === "thinking" && message.seq !== undefined;
    const toolResult = message.role === "tool" && message.toolPhase !== "call";
    if (!settledThought && !toolResult) {
      if (message.role !== "tool" && message.role !== "screen") trace = null;
      continue;
    }
    const key = settledThought
      ? `thinking:${message.seq}`
      : getToolMessageKey(message, index);
    if (!trace || trace.agent !== message.agent) {
      trace = { key: `trace:${key}`, agent: message.agent, items: [] };
    }
    // Thoughts only join once the turn is stored; the first tool keeps an opened trace open.
    if (toolResult && trace.items.every((item) => item.message.role !== "tool")) {
      trace.key = `trace:${key}`;
    }
    trace.items.push({ message, key });
    traces.set(message, trace);
  }
  return traces;
}

const TASK_STATES = {
  running: { label: "Working", icon: "spinner", class: "animate-spin text-ink-subtle" },
  finished: { label: "Done", icon: "confirmation", class: "text-ink-subtle" },
  failed: { label: "Failed", icon: "alert-circle", class: "text-red-600" },
  stopped: { label: "Stopped", icon: "cancel", class: "text-ink-subtle" },
  idle: { label: "", icon: "comment", class: "text-ink-subtle" },
} as const satisfies Record<string, { label: string; icon: IconName; class: string }>;

export function toolLabel(name: string | undefined): string {
  if (!name) return "Tool";
  if (name === "bash") return "Command";
  if (name === "javascript") return "Code";
  const words = name.replace(/_/g, " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function toolIcon(name: string | undefined): IconName {
  if (!name) return "function";
  if (name === "bash" || name === "javascript") return "source-code";
  if (name.startsWith("search_") || name.startsWith("find_") || name === "web_search")
    return "search";
  if (/^(get|read|list)_/.test(name)) return "document";
  if (/^(create|update|edit|write|upload)_/.test(name)) return "edit-entry";
  if (/^(delete|remove)_/.test(name)) return "delete-entry";
  return "function";
}

function describeToolCalls(name: string | undefined, count: number): string {
  const tool = name ?? "";
  if (tool === "bash") return count === 1 ? "Ran a command" : `Ran ${count} commands`;
  if (tool === "javascript") return count === 1 ? "Ran code" : `Ran code ${count} times`;
  if (tool.startsWith("search_") || tool.startsWith("find_") || tool === "web_search")
    return count === 1 ? "Searched" : `Searched ${count} times`;
  if (/^(get|read|list)_/.test(tool))
    return count === 1 ? "Read a document" : `Read ${count} documents`;
  if (/^(create|update|edit|write)_/.test(tool))
    return count === 1 ? "Edited a document" : `Edited ${count} documents`;
  if (/^(delete|remove)_/.test(tool))
    return count === 1 ? "Deleted a document" : `Deleted ${count} documents`;
  if (tool === "upload_artifact")
    return count === 1 ? "Uploaded a file" : `Uploaded ${count} files`;
  const label = toolLabel(name);
  return count === 1 ? label : `${label} ×${count}`;
}

function describeTrace(trace: TurnTrace): string {
  const counts = new Map<string, number>();
  for (const { message } of trace.items) {
    if (message.role !== "tool") continue;
    const name = message.toolName ?? "";
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  if (counts.size === 0) return "Thought it through";
  return [...counts].map(([name, count]) => describeToolCalls(name, count)).join(", ");
}

export function BotAvatar(props: { avatar: string | null; class?: string }) {
  return (
    <span
      class={`flex shrink-0 items-center justify-center bg-accent-soft text-accent-text ${props.class ?? "h-5 w-5 rounded-control text-ui-sm"}`}
    >
      <Show when={props.avatar} fallback={<Icon class="h-3.5 w-3.5" name="agent-chat" />}>
        {props.avatar}
      </Show>
    </span>
  );
}

function decorateCodeBlocks(root: HTMLElement) {
  for (const pre of root.querySelectorAll("pre")) {
    const code = pre.querySelector("code");
    const language =
      [...(code?.classList ?? [])]
        .find((name) => name.startsWith("language-"))
        ?.slice("language-".length) ?? "";
    const wrapper = document.createElement("div");
    wrapper.className = "code-block";
    const bar = document.createElement("div");
    bar.className = "code-block-bar";
    const label = document.createElement("span");
    label.textContent = language;
    const copy = document.createElement("button");
    copy.type = "button";
    copy.textContent = "Copy";
    copy.addEventListener("click", () => {
      void navigator.clipboard.writeText(pre.textContent ?? "").then(() => {
        copy.textContent = "Copied";
        setTimeout(() => {
          copy.textContent = "Copy";
        }, 1500);
      });
    });
    bar.append(label, copy);
    pre.replaceWith(wrapper);
    wrapper.append(bar, pre);
  }
}

function isImageOnlyParagraph(node: Element): boolean {
  if (node.tagName !== "P") return false;
  let imageCount = 0;
  for (const child of Array.from(node.childNodes)) {
    if (child.nodeType === Node.TEXT_NODE) {
      if ((child.textContent ?? "").trim().length > 0) return false;
    } else if (child.nodeType === Node.ELEMENT_NODE) {
      const el = child as Element;
      if (el.tagName === "IMG") {
        imageCount++;
      } else if (el.tagName === "BR") {
      } else {
        return false;
      }
    }
  }
  return imageCount > 0;
}

interface LightboxImage {
  url: string;
  alt: string;
}

type ChatLightbox = HTMLElement & {
  opened: boolean;
  lastActiveElement: HTMLElement | null;
  show: () => Promise<void>;
  hide: () => Promise<void>;
};

function openLightboxWithoutViewTransition(element: HTMLElement) {
  (
    element as HTMLElement & { requireStartViewTransition: () => unknown }
  ).requireStartViewTransition = () => (update: () => unknown) => {
    const done = Promise.resolve(update()).then(() => undefined);
    return { updateCallbackDone: done, ready: done, finished: done };
  };
}

const MAX_GALLERY_TILES = 4;

function buildImageGallery(
  images: HTMLImageElement[],
  onOpen: (items: LightboxImage[], index: number, trigger: HTMLElement) => void,
): HTMLDivElement {
  const items: LightboxImage[] = images.map((img) => ({
    url: img.getAttribute("src") ?? "",
    alt: (img.alt ?? "").trim(),
  }));

  const visibleCount = Math.min(images.length, MAX_GALLERY_TILES);
  const overflowCount = images.length - visibleCount;

  const grid = document.createElement("div");
  grid.className = "markdown-image-gallery";
  grid.dataset.count = String(visibleCount);

  for (let idx = 0; idx < visibleCount; idx++) {
    const img = images[idx]!;
    const tile = document.createElement("button");
    tile.type = "button";
    tile.className = "markdown-image-gallery-tile";
    if (items[idx]!.alt) tile.title = items[idx]!.alt;
    tile.addEventListener("click", () => onOpen(items, idx, tile));

    img.loading = "lazy";
    img.decoding = "async";
    tile.append(img);

    if (idx === visibleCount - 1 && overflowCount > 0) {
      const more = document.createElement("div");
      more.className = "markdown-image-gallery-more";
      more.textContent = `+${overflowCount}`;
      tile.append(more);
    }

    grid.append(tile);
  }

  return grid;
}

function decorateImageGalleries(
  container: HTMLElement,
  onOpen: (items: LightboxImage[], index: number, trigger: HTMLElement) => void,
): void {
  const children = Array.from(container.children);
  let i = 0;
  while (i < children.length) {
    const start = children[i];
    if (!start || !isImageOnlyParagraph(start)) {
      i++;
      continue;
    }
    const group: Element[] = [start];
    let j = i + 1;
    while (j < children.length && isImageOnlyParagraph(children[j]!)) {
      group.push(children[j]!);
      j++;
    }
    const images: HTMLImageElement[] = [];
    for (const p of group) {
      images.push(...Array.from(p.querySelectorAll("img")));
    }
    if (images.length >= 2) {
      const gallery = buildImageGallery(images, onOpen);
      start.replaceWith(gallery);
      for (let k = 1; k < group.length; k++) group[k]?.remove();
    } else if (images.length === 1) {
      const img = images[0]!;
      if (!img.closest("a") && !img.closest("button")) {
        const item: LightboxImage = {
          url: img.getAttribute("src") ?? "",
          alt: (img.alt ?? "").trim(),
        };
        const button = document.createElement("button");
        button.type = "button";
        button.className = "markdown-image-trigger";
        button.addEventListener("click", () => onOpen([item], 0, button));
        img.replaceWith(button);
        button.append(img);
      }
    }
    i = j;
  }
}

function MarkdownSegment(props: {
  content: string;
  class?: string;
  onOpenLightbox: (items: LightboxImage[], index: number, trigger: HTMLElement) => void;
}) {
  let element: HTMLDivElement | undefined;
  createEffect(() => {
    const html = renderMessageMarkdown(props.content);
    if (!element) return;
    element.innerHTML = html;
    decorateCodeBlocks(element);
    decorateImageGalleries(element, props.onOpenLightbox);
    void highlightStaticCodeBlocks(element);
  });
  return <div ref={element} class={`markdown-content ${props.class ?? ""}`} />;
}

function MarkdownContent(props: { content: string; class?: string }) {
  let lightbox: ChatLightbox | undefined;
  let contentImg: HTMLImageElement | undefined;
  let animation: Animation | undefined;
  let generation = 0;

  const segments = createMemo(() => splitMessageSegments(props.content));
  const [lightboxItems, setLightboxItems] = createSignal<LightboxImage[]>([]);
  const [viewedIndex, setViewedIndex] = createSignal(0);
  const [cursor, setCursor] = createSignal(0);
  const viewed = createMemo(() => lightboxItems()[viewedIndex()]);

  function preload(index: number) {
    const item = lightboxItems()[index];
    if (!item?.url) return Promise.resolve();
    const image = new Image();
    image.src = item.url;
    return image.decode?.().catch(() => {}) ?? Promise.resolve();
  }

  function openLightbox(items: LightboxImage[], index: number, trigger: HTMLElement) {
    setLightboxItems(items);
    setCursor(index);
    setViewedIndex(index);
    void preload(index - 1);
    void preload(index + 1);
    queueMicrotask(() => {
      if (lightbox) {
        lightbox.lastActiveElement = trigger;
        void lightbox.show();
      }
    });
  }

  async function swap(index: number, offset: number) {
    const image = contentImg;
    const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    if (!image || reduced) {
      await preload(index);
      setViewedIndex(index);
      return;
    }
    const token = ++generation;
    animation?.cancel();
    animation = image.animate(
      [{ opacity: 0, transform: `translateX(${offset * -24}px)` }],
      { duration: 90, easing: "ease-in", fill: "forwards" },
    );
    await Promise.all([animation.finished.catch(() => {}), preload(index)]);
    if (token !== generation) return;
    setViewedIndex(index);
    animation.cancel();
    animation = image.animate(
      [
        { opacity: 0, transform: `translateX(${offset * 24}px)` },
        { opacity: 1, transform: "none" },
      ],
      { duration: 140, easing: "ease-out" },
    );
  }

  function step(offset: number) {
    const next = cursor() + offset;
    if (next < 0 || next >= lightboxItems().length) return;
    setCursor(next);
    void preload(next + offset);
    void swap(next, offset);
  }

  useLightboxNavigation({ isOpen: () => lightbox?.opened ?? false, step });

  return (
    <>
      <For each={segments()}>
        {(segment) =>
          segment.type === "ui" ? (
            <ChatUiBlock source={segment.content} onOpenLightbox={openLightbox} />
          ) : (
            <MarkdownSegment
              content={segment.content}
              class={props.class}
              onOpenLightbox={openLightbox}
            />
          )
        }
      </For>
      <Show when={viewed()}>
        {(item) => (
          <a-lightbox
            ref={(el) => {
              lightbox = el as ChatLightbox;
              openLightboxWithoutViewTransition(el);
            }}
            class="pointer-events-none fixed h-0 w-0 overflow-hidden opacity-0"
          >
            <img slot="trigger" src={item().url} alt="" aria-hidden="true" />
            <img
              ref={(el) => {
                contentImg = el;
              }}
              slot="content"
              src={item().url}
              loading="lazy"
              class="max-h-[calc(100dvh-8rem)] max-w-[90vw] rounded-lg object-contain shadow-2xl md:max-w-[calc(100vw-9rem)]"
              alt={item().alt}
            />
            <LightboxControls
              url={item().url}
              filename={item().alt || "image"}
              hasPrevious={cursor() > 0}
              hasNext={cursor() < lightboxItems().length - 1}
              onStep={step}
              onClose={() => void lightbox?.hide()}
            />
          </a-lightbox>
        )}
      </Show>
    </>
  );
}

export type RoleProposals = {
  changes: (proposal: RoleProposalData) => RoleChange[];
  status: (proposal: RoleProposalData) => RoleProposalStatus;
  apply?: (proposal: RoleProposalData) => Promise<void>;
};

type RoleProposalData = NonNullable<AIChatMessage["proposal"]>;

const PROPOSAL_STATUS = {
  pending: {
    label: "Pending",
    class: "bg-amber-500/15 text-warning-text dark:text-warning",
  },
  applied: {
    label: "Applied",
    class: "bg-success-soft text-success-text dark:text-success",
  },
  outdated: { label: "Outdated", class: "bg-surface-sunken0/15 text-ink-muted" },
} as const;

function RoleProposal(props: {
  proposal: RoleProposalData;
  proposals: RoleProposals;
  nameOf: (authorId: string | null) => string;
}) {
  const [pending, setPending] = createSignal(false);
  const [error, setError] = createSignal("");
  const [showChanges, setShowChanges] = createSignal(false);
  const lang = useLocale();
  const status = () => props.proposals.status(props.proposal);
  const settled = () => status() !== "pending";

  async function apply(run: (proposal: RoleProposalData) => Promise<void>) {
    setPending(true);
    setError("");
    try {
      await run(props.proposal);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Could not apply the change");
    } finally {
      setPending(false);
    }
  }

  return (
    <div class="my-1.5 overflow-hidden rounded-panel border border-line bg-surface shadow-xs">
      <div class="flex items-start gap-3 p-3">
        <span class="flex h-8 w-8 shrink-0 items-center justify-center rounded-card bg-accent-soft text-accent-text">
          <Icon class="h-4 w-4" name="edit-entry" />
        </span>
        <div class="min-w-0 flex-1">
          <div class="flex items-center gap-2">
            <span class="font-semibold text-ink text-ui-sm">Role update</span>
            <span
              class={`flex items-center gap-1 rounded-full px-2 py-0.5 font-medium text-[0.65rem] uppercase tracking-wide ${PROPOSAL_STATUS[status()].class}`}
            >
              <Show when={status() === "applied"}>
                <Icon class="h-3 w-3" name="confirmation" />
              </Show>
              {PROPOSAL_STATUS[status()].label}
            </span>
          </div>
          <Show when={props.proposal.applied}>
            {(applied) => (
              <p class="mt-1 text-ink-subtle text-ui-xs">
                Applied by {props.nameOf(applied().by)} · {formatTime(applied().at, lang)}
              </p>
            )}
          </Show>
          <Show when={status() === "outdated"}>
            <p class="mt-1 text-ink-subtle text-ui-xs">
              The role changed since this was proposed.
            </p>
          </Show>
        </div>
        <Show when={!settled()}>
          <Show
            when={props.proposals.apply}
            fallback={
              <span class="shrink-0 self-center text-ink-subtle text-ui-xs">
                Waiting for an editor
              </span>
            }
          >
            {(run) => (
              <button
                type="button"
                disabled={pending()}
                class="shrink-0 self-center rounded-card bg-accent px-3 py-1.5 font-medium text-ui-sm text-white shadow-xs transition-colors hover:bg-accent-hover disabled:opacity-60"
                onClick={() => void apply(run())}
              >
                {pending() ? "Applying…" : "Apply"}
              </button>
            )}
          </Show>
        </Show>
      </div>

      <Show
        when={!settled() || showChanges()}
        fallback={
          <button
            type="button"
            class="flex w-full items-center gap-1 border-line border-t px-3 py-2 text-ink-subtle text-ui-xs transition-colors hover:bg-surface-sunken0/5 hover:text-ink"
            onClick={() => setShowChanges(true)}
          >
            <Icon class="h-3 w-3" name="chevron-right-small" />
            Show changes
          </button>
        }
      >
        <div class="max-h-64 overflow-auto whitespace-pre-wrap border-line border-t bg-surface-sunken px-4 py-3 text-ink-muted text-ui-sm leading-relaxed">
          <For each={props.proposals.changes(props.proposal)}>
            {(part) => (
              <Show when={part.kind !== "same"} fallback={<span>{part.text}</span>}>
                <Show
                  when={part.kind === "add"}
                  fallback={
                    <del class="text-ink-subtle line-through decoration-red-500/70">
                      {part.text}
                    </del>
                  }
                >
                  <ins class="rounded bg-success-soft px-0.5 text-success-text no-underline dark:text-success">
                    {part.text}
                  </ins>
                </Show>
              </Show>
            )}
          </For>
        </div>
      </Show>

      <Show when={error()}>
        <p class="border-line border-t px-3 py-2 text-danger-text text-ui-sm">
          {error()}
        </p>
      </Show>
    </div>
  );
}

const VISIBLE_EVENT_FIELDS = 6;

function EventFields(props: {
  fields: Array<{ label: string; value: string }>;
  quiet: boolean;
}) {
  const [expanded, setExpanded] = createSignal(false);
  const shown = () =>
    expanded() ? props.fields : props.fields.slice(0, VISIBLE_EVENT_FIELDS);
  const hidden = () => props.fields.length - shown().length;
  return (
    <div class="mt-1.5 flex flex-wrap items-center gap-1.5 text-ui-xs">
      <For each={shown()}>
        {(field) => (
          <span
            class="inline-flex max-w-full items-center gap-1 rounded-control bg-surface-sunken0/10 px-1.5 py-0.5"
            title={`${field.label}: ${field.value}`}
          >
            <span class="shrink-0 text-ink-subtle">{field.label}</span>
            <span class="truncate font-medium text-ink">{field.value}</span>
          </span>
        )}
      </For>
      <Show when={hidden() > 0}>
        <button
          type="button"
          class="rounded-control px-1.5 py-0.5 text-ink-subtle hover:bg-surface-sunken0/10 hover:text-ink"
          onClick={() => setExpanded(true)}
        >
          +{hidden()} more
        </button>
      </Show>
      <Show when={props.quiet}>
        <span class="text-ink-subtle">No reply needed</span>
      </Show>
    </div>
  );
}

const GROUP_GAP_MS = 7 * 60_000;

const LOAD_OLDER_THRESHOLD = 160;
const LONG_PRESS_MS = 500;
const LONG_PRESS_SLOP = 10;

type MessageAction = { icon: IconName; label: string; run: () => void };

async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {}

  const field = document.createElement("textarea");
  field.value = text;
  field.setAttribute("readonly", "");
  field.style.cssText = "position:fixed;top:0;opacity:0;pointer-events:none";
  document.body.append(field);
  field.select();
  try {
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    field.remove();
  }
}

function formatTurnForClipboard(messages: readonly AIChatMessage[]): string {
  const sections: string[] = [];
  const push = (heading: string, body: string) => {
    if (body.trim()) sections.push(`## ${heading}\n\n${body}`);
  };

  for (const message of messages) {
    if (message.role === "tool") {
      const name = message.toolName ?? "tool";
      const heading = message.isError
        ? `Tool error: ${name}`
        : message.toolPhase === "call"
          ? `Tool call: ${name}`
          : `Tool result: ${name}`;
      push(heading, message.content);
    } else if (message.role === "thinking") {
      push("Thinking", message.content);
    } else if (message.role === "user") {
      push("User", message.content);
    } else if (message.role === "assistant") {
      push("Assistant", message.content);
    } else if (message.role === "system") {
      push("System", message.content);
    }
    for (const attachment of message.attachments ?? []) {
      push(
        "Attachment",
        `${attachment.name} (${attachment.type}, ${formatFileSize(attachment.size)})\n${attachment.url}`,
      );
    }
  }

  return sections.join("\n\n");
}

export function AIChatMessages(props: Props) {
  const lang = useLocale();
  let messagesContainer: HTMLDivElement | undefined;
  let messagesContent: HTMLDivElement | undefined;
  const [shouldFollowMessages, setShouldFollowMessages] = createSignal(true);
  const [expandedToolMessages, setExpandedToolMessages] = createSignal(new Set<string>());
  const [copiedAssistantMessageTimestamp, setCopiedAssistantMessageTimestamp] =
    createSignal<number | null>(null);
  const [copiedTraceKey, setCopiedTraceKey] = createSignal<string | null>(null);
  const [showLoading, setShowLoading] = createSignal(false);

  let scrollAnimationFrame: number | null = null;
  let settleAnimationFrame: number | null = null;
  let lastUserScrollAt = 0;
  let clearCopiedAssistantMessageTimer: ReturnType<typeof setTimeout> | null = null;
  let clearCopiedTraceTimer: ReturnType<typeof setTimeout> | null = null;

  const turnTraces = createMemo(() => groupTurnTraces(props.messages));

  // A spinner that appears instantly reads as a flash on fast loads, so only
  // show the placeholder when the fetch actually takes a moment.
  createEffect(() => {
    if (!props.loading) {
      setShowLoading(false);
      return;
    }
    const timer = setTimeout(() => setShowLoading(true), 150);
    onCleanup(() => clearTimeout(timer));
  });

  function isMessageShown(message: AIChatMessage): boolean {
    if (message.role === "screen") return false;
    const trace = turnTraces().get(message);
    if (trace) return trace.items[0]?.message === message;
    return message.role !== "tool";
  }

  const rows = createMemo(() => props.messages.filter(isMessageShown));

  const dayStarts = createMemo(() => {
    const starts = new Map<AIChatMessage, number>();
    let last: number | null = null;
    for (const message of rows()) {
      const day = new Date(message.timestamp).setHours(0, 0, 0, 0);
      if (last !== null && day <= last) continue;
      starts.set(message, day);
      last = day;
    }
    return starts;
  });
  const latestDay = createMemo(() => [...dayStarts().values()].at(-1) ?? 0);

  const groupStarts = createMemo(() => {
    const starts = new Set<AIChatMessage>();
    let author: string | null = null;
    let last = 0;
    for (const message of rows()) {
      const key =
        message.role === "user" && !message.agent
          ? `user:${message.authorId ?? ""}`
          : message.role !== "user" && message.agent
            ? `agent:${message.agent}`
            : message.role === "system"
              ? null
              : "bot";
      if (key !== author || message.timestamp - last > GROUP_GAP_MS) starts.add(message);
      author = key;
      last = message.timestamp;
    }
    return starts;
  });

  const turnDocuments = createMemo(() => {
    const known = new Map<string, ChatDocumentRef>();
    for (const message of props.messages) {
      for (const document of message.documents ?? []) {
        const earlier = known.get(document.id);
        known.set(document.id, {
          id: document.id,
          title: document.title ?? earlier?.title,
          slug: document.slug ?? earlier?.slug,
        });
      }
    }

    const links = new Map<AIChatMessage, ChatDocumentRef[]>();
    let changed: ChatDocumentRef[] = [];
    let anchor: AIChatMessage | null = null;
    const flush = () => {
      if (!anchor || changed.length === 0) return;
      const byId = new Map<string, ChatDocumentRef>();
      for (const document of changed) {
        const earlier = byId.get(document.id);
        const info = known.get(document.id);
        const properties =
          earlier?.properties || document.properties
            ? { ...earlier?.properties, ...document.properties }
            : undefined;
        byId.set(document.id, {
          id: document.id,
          title: document.title ?? earlier?.title ?? info?.title,
          slug: document.slug ?? earlier?.slug ?? info?.slug,
          ...(properties ? { properties } : {}),
        });
      }
      links.set(anchor, [...byId.values()]);
    };
    for (const message of props.messages) {
      if (message.role === "user") {
        flush();
        changed = [];
        anchor = null;
        continue;
      }
      if (message.documents?.length) changed.push(...message.documents);
      if (isMessageShown(message)) anchor = message;
    }
    flush();
    return links;
  });

  function isFromPerson(message: AIChatMessage): boolean {
    return message.role === "user" && !message.agent;
  }

  /** Whether sender and time stand above a message. In a private chat only a runner's agent needs it. */
  function hasCaption(message: AIChatMessage): boolean {
    if (!groupStarts().has(message)) return false;
    return Boolean(props.shared || (message.role !== "user" && message.agent));
  }

  function captionOf(message: AIChatMessage): { name: string; avatar: JSX.Element } {
    const botAvatar = (avatar: string | null) => (
      <BotAvatar avatar={avatar} class="h-6 w-6 rounded-full text-ui-sm" />
    );
    if (message.role !== "user" && message.agent) {
      return { name: message.agent, avatar: botAvatar(null) };
    }
    if (!isFromPerson(message)) {
      const bot = props.bot ?? { name: "Assistant", avatar: null };
      return { name: bot.name, avatar: botAvatar(bot.avatar) };
    }
    const author = message.authorId ? props.authorOf?.(message.authorId) : undefined;
    return {
      name: author?.name ?? "Someone",
      avatar: (
        <vektor-avatar
          size="24"
          attr:user-id={message.authorId ?? undefined}
          prop:user={author}
        />
      ),
    };
  }

  function internalAuthorOf(message: AIChatMessage): ChatAuthor | undefined {
    const author = message.authorId ? props.authorOf?.(message.authorId) : undefined;
    if (author?.bot || author?.event) return author;
    return undefined;
  }

  const taskOutcomes = createMemo(
    () =>
      new Map(
        props.messages.flatMap(({ task }) =>
          task?.outcome ? [[task.threadId, task.outcome] as const] : [],
        ),
      ),
  );

  function renderTask(task: NonNullable<AIChatMessage["task"]>) {
    const state = () =>
      props.isThreadRunning?.(task.threadId)
        ? TASK_STATES.running
        : TASK_STATES[taskOutcomes().get(task.threadId) ?? "idle"];
    return (
      <button
        type="button"
        class="mt-1 flex max-w-full items-center gap-2 rounded-control border border-line bg-surface-sunken px-2.5 py-1.5 text-ui-sm transition-colors hover:border-line-emphasis hover:bg-surface-hover"
        onClick={() => props.onOpenAgentThread?.(task.threadId)}
      >
        <Icon class={`h-3.5 w-3.5 shrink-0 ${state().class}`} name={state().icon} />
        <span class="truncate font-medium text-accent-text">{task.title}</span>
        <span class="shrink-0 text-ink-subtle">{state().label}</span>
        <Icon class="h-3 w-3 shrink-0 text-ink-subtle" name="chevron-right-small" />
      </button>
    );
  }

  function describeInternalRow(message: AIChatMessage, author: ChatAuthor) {
    if (message.task) {
      return {
        name: message.task.title,
        action: message.task.outcome,
        label: "Result",
        icon: "agent-chat" as const,
      };
    }
    if (message.fromBot) {
      return {
        name: author.name,
        action: "sent a message",
        label: "Message",
        icon: "agent-chat" as const,
      };
    }
    if (author.bot) {
      return {
        name: author.name,
        action: "ran a scheduled task",
        label: "Trigger prompt",
        icon: "refresh" as const,
      };
    }
    return {
      name: author.name,
      action: "posted an event",
      label: "Event",
      icon: "bolt" as const,
    };
  }

  function renderInternalRow(message: AIChatMessage, author: ChatAuthor) {
    const row = describeInternalRow(message, author);
    return (
      <div class="mt-6 px-4">
        <details class="group/trigger" open={message.fromBot}>
          <summary class="flex cursor-pointer list-none items-center gap-2 text-ink-subtle text-ui-xs">
            <span class="h-px flex-1 bg-surface-active" />
            <span class="flex items-center gap-1.5 whitespace-nowrap rounded-full px-2 py-0.5 transition-colors hover:bg-surface-sunken0/5 hover:text-ink-muted">
              <Icon class="h-3 w-3 shrink-0 text-ink-subtle" name={row.icon} />
              <span class="font-medium text-ink-muted">{row.name}</span>
              <span>{row.action}</span>
              <span class="text-ink-disabled">{formatTime(message.timestamp, lang)}</span>
              <Icon
                class="h-3 w-3 shrink-0 transition-transform group-open/trigger:rotate-90"
                name="chevron-right-small"
              />
            </span>
            <span class="h-px flex-1 bg-surface-active" />
          </summary>
          <div class="mt-1 rounded-control border border-line bg-surface-sunken px-3 py-2 text-ui-xs leading-relaxed">
            <div class="mb-1 font-medium text-ink-subtle">{row.label}</div>
            <pre class="max-h-80 overflow-auto whitespace-pre-wrap font-mono text-ink-subtle">
              {message.content}
            </pre>
            <Show when={!message.task && (message.eventFields?.length || message.quiet)}>
              <EventFields fields={message.eventFields ?? []} quiet={!!message.quiet} />
            </Show>
          </div>
        </details>
        {renderThreadChip(message)}
      </div>
    );
  }

  function renderUserContent(message: AIChatMessage) {
    return (
      <>
        <MarkdownContent content={message.content} class="text-ui-lg leading-relaxed" />
        <Show when={message.eventFields?.length || message.quiet}>
          <EventFields fields={message.eventFields ?? []} quiet={!!message.quiet} />
        </Show>
        <Show when={message.attachments?.length}>
          <div class="mt-2 mb-1 space-y-1.5">
            <For each={message.attachments}>
              {(attachment) => (
                <div class="max-w-[28rem] overflow-hidden rounded-card border border-line bg-surface text-ui-sm">
                  <Show when={attachment.isImage}>
                    <a href={attachment.url} target="_blank" rel="noopener noreferrer">
                      <img
                        src={attachmentPreviewUrl(attachment)}
                        alt={attachment.name}
                        class="block max-h-80 w-full bg-surface-sunken object-contain"
                        decoding="async"
                        loading="lazy"
                      />
                    </a>
                  </Show>
                  <Show when={attachment.type.startsWith("video/")}>
                    {/* biome-ignore lint/a11y/useMediaCaption: a user's upload comes with no captions to offer. */}
                    <video
                      src={attachment.url}
                      controls
                      preload="metadata"
                      class="block max-h-80 w-full bg-black"
                    />
                  </Show>
                  <Show when={attachment.type.startsWith("audio/")}>
                    {/* biome-ignore lint/a11y/useMediaCaption: a user's upload comes with no captions to offer. */}
                    <audio
                      src={attachment.url}
                      controls
                      preload="metadata"
                      class="block w-full"
                    />
                  </Show>
                  <a
                    href={attachment.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    class="block px-2 py-1.5 transition-colors hover:bg-surface-sunken"
                  >
                    <span class="font-medium">{attachment.name}</span>
                    <span class="ml-1 text-ink-subtle">
                      {formatFileSize(attachment.size)}
                    </span>
                  </a>
                </div>
              )}
            </For>
          </div>
        </Show>
      </>
    );
  }

  function renderThreadChip(message: AIChatMessage) {
    const seq = message.seq;
    const open = props.onOpenThread; // solid-reactivity-ok: render helper, called from tracked JSX
    const thread = seq === undefined ? undefined : props.threadOf?.(seq);
    if (seq === undefined || !open || !thread?.messageCount) return null;
    return (
      <button
        type="button"
        class="mt-2 flex items-center gap-2 rounded-control border border-line bg-surface-sunken px-2.5 py-1.5 text-ui-sm transition-colors hover:border-line-emphasis hover:bg-surface-hover"
        onClick={() => open(seq)}
      >
        <Icon class="h-3.5 w-3.5 text-ink-subtle" name="comment" />
        <span class="font-medium text-accent-text">
          {thread.messageCount === 1 ? "1 reply" : `${thread.messageCount ?? 0} replies`}
        </span>
        <Icon class="h-3 w-3 text-ink-subtle" name="chevron-right-small" />
      </button>
    );
  }

  function openDocumentLink(event: MouseEvent, document: ChatDocumentRef) {
    const open = props.onOpenDocument; // solid-reactivity-ok: event handler, re-reads per click
    if (
      !open ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    ) {
      return;
    }
    event.preventDefault();
    open(document);
  }

  function renderDocumentLinks(message: AIChatMessage) {
    const documents = turnDocuments().get(message);
    if (!documents || !props.documentHref) return null;
    const hasPropertyChanges = documents.some(
      (document) =>
        document.properties && Object.keys(document.properties).length > 0,
    );
    if (!hasPropertyChanges) {
      return (
        <div class="mt-1 flex flex-wrap gap-1.5">
          <For each={documents}>
            {(document) => (
              <a
                href={props.documentHref?.(document)}
                onClick={(event) => openDocumentLink(event, document)}
                class="flex min-w-0 max-w-full items-center gap-2 rounded-control border border-line bg-surface-sunken px-2.5 py-1.5 text-ui-sm transition-colors hover:border-line-emphasis hover:bg-surface-hover"
              >
                <Icon class="h-3.5 w-3.5 shrink-0 text-ink-subtle" name="document" />
                <span class="min-w-0 truncate font-medium text-accent-text">
                  {document.title ?? "Document"}
                </span>
                <Icon
                  class="h-3 w-3 shrink-0 text-ink-subtle"
                  name="chevron-right-small"
                />
              </a>
            )}
          </For>
        </div>
      );
    }
    return (
      <div class="mt-2.5 w-full max-w-full divide-y divide-line/70 overflow-hidden rounded-card border border-line bg-surface-sunken/60">
        <For each={documents}>
          {(document) => {
            const entries = Object.entries(document.properties ?? {});
            return (
              <a
                href={props.documentHref?.(document)}
                onClick={(event) => openDocumentLink(event, document)}
                class="flex min-w-0 flex-col gap-1 px-3 py-2 transition-colors hover:bg-surface-hover"
              >
                <div class="flex min-w-0 items-center gap-2 text-ui-sm">
                  <Icon class="h-3.5 w-3.5 shrink-0 text-ink-subtle" name="document" />
                  <span class="min-w-0 flex-1 truncate font-medium text-ink">
                    {document.title ?? "Document"}
                  </span>
                  <Icon
                    class="h-3 w-3 shrink-0 text-ink-subtle"
                    name="chevron-right-small"
                  />
                </div>
                <Show when={entries.length > 0}>
                  <dl class="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-0.5 pl-[1.375rem] text-ui-xs leading-relaxed">
                    <For each={entries}>
                      {([key, value]) => (
                        <>
                          <dt class="text-ink-subtle">{key}</dt>
                          <dd class="min-w-0 truncate text-ink">
                            <Show
                              when={value !== null}
                              fallback={
                                <span class="text-ink-subtle line-through">removed</span>
                              }
                            >
                              {value}
                            </Show>
                          </dd>
                        </>
                      )}
                    </For>
                  </dl>
                </Show>
              </a>
            );
          }}
        </For>
      </div>
    );
  }

  function messageActions(message: AIChatMessage): MessageAction[] {
    const seq = message.seq;
    const copied = copiedAssistantMessageTimestamp() === message.timestamp;
    return [
      {
        icon: copied ? "confirmation" : "copy",
        label: copied ? "Copied!" : "Copy text",
        run: () => void copyAssistantMessage(message),
      },
      ...(seq !== undefined && props.onRevert && props.canRevert?.(message)
        ? [
            {
              icon: "undo" as const,
              label: "Edit from here",
              run: () => props.onRevert?.(seq),
            },
          ]
        : []),
      ...(seq !== undefined &&
      props.onOpenThread &&
      (!props.existingThreadsOnly || props.threadOf?.(seq))
        ? [
            {
              icon: "comment" as const,
              label: props.threadOf?.(seq) ? "Open thread" : "Reply in thread",
              run: () => props.onOpenThread?.(seq),
            },
          ]
        : []),
    ];
  }

  function renderToolbar(message: AIChatMessage) {
    return (
      <div
        class="absolute right-4 z-10 flex pointer-coarse:hidden items-center rounded-control bg-surface opacity-0 shadow-xs ring-1 ring-line transition-opacity focus-within:opacity-100 group-hover/message:opacity-100"
        classList={{
          // A person's caption is on this side too, so the toolbar clears it.
          "-top-7": hasCaption(message) && isFromPerson(message),
          "-top-4": !(hasCaption(message) && isFromPerson(message)),
        }}
      >
        <Show when={!hasCaption(message)}>
          <span class="px-2 text-ink-subtle text-ui-xs">
            {formatTime(message.timestamp, lang)}
          </span>
        </Show>
        <For each={messageActions(message)}>
          {(action) => (
            <IconButton
              class="h-7 w-7 text-ink-subtle [&_.svg-icon]:h-3.5 [&_.svg-icon]:w-3.5"
              icon={action.icon}
              label={action.label}
              tooltipPos="top"
              onClick={action.run}
            />
          )}
        </For>
      </div>
    );
  }

  const [menu, setMenu] = createSignal<{
    message: AIChatMessage;
    x: number;
    y: number;
  } | null>(null);
  let menuTrigger: ContextMenuHandle | undefined;

  function longPress(message: AIChatMessage) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let start: { x: number; y: number } | null = null;
    let opened = false;
    const cancel = () => {
      clearTimeout(timer);
      timer = undefined;
      start = null;
    };
    onCleanup(cancel);
    return {
      onTouchStart(event: TouchEvent) {
        cancel();
        opened = false;
        const touch = event.touches[0];
        if (event.touches.length !== 1 || !touch) return;
        start = { x: touch.clientX, y: touch.clientY };
        const at = start;
        timer = setTimeout(() => {
          timer = undefined;
          opened = true;
          setMenu({ message, ...at });
          menuTrigger?.show();
          navigator.vibrate?.(10);
        }, LONG_PRESS_MS);
      },
      onTouchMove(event: TouchEvent) {
        const touch = event.touches[0];
        if (!start || !touch) return;
        if (
          Math.hypot(touch.clientX - start.x, touch.clientY - start.y) > LONG_PRESS_SLOP
        )
          cancel();
      },
      onTouchEnd(event: TouchEvent) {
        cancel();
        if (opened) event.preventDefault();
      },
      onTouchCancel: cancel,
      onContextMenu(event: MouseEvent) {
        if (matchMedia("(pointer: coarse)").matches) event.preventDefault();
      },
    };
  }

  function renderRow(message: AIChatMessage, body: JSX.Element, actions: boolean) {
    const start = () => groupStarts().has(message);
    const fromPerson = () => isFromPerson(message);
    const press = actions ? longPress(message) : undefined;
    return (
      // biome-ignore lint/a11y/noStaticElementInteractions: the long press is a touch shortcut to the actions the toolbar and menu offer as buttons.
      <div
        class="group/message relative flex min-w-0 flex-col px-4"
        classList={{
          "items-end": fromPerson(),
          "items-start": !fromPerson(),
          "mt-10": start() && fromPerson(),
          "mt-5": start() && !fromPerson(),
          "mt-2": !start(),
          "pointer-coarse:select-none pointer-coarse:[-webkit-touch-callout:none]":
            actions,
        }}
        onTouchStart={press?.onTouchStart}
        onTouchMove={press?.onTouchMove}
        onTouchEnd={press?.onTouchEnd}
        onTouchCancel={press?.onTouchCancel}
        onContextMenu={press?.onContextMenu}
      >
        <Show when={hasCaption(message) && captionOf(message)}>
          {(caption) => (
            <div
              class="mb-1.5 flex items-center gap-2"
              classList={{ "flex-row-reverse": fromPerson() }}
            >
              {caption().avatar}
              <span class="font-medium text-ink text-ui">{caption().name}</span>
              <span class="text-ink-subtle text-ui-xs">
                {formatTime(message.timestamp, lang)}
              </span>
            </div>
          )}
        </Show>
        <div
          class={
            fromPerson()
              ? "min-w-0 max-w-[85%] rounded-card bg-surface-sunken px-3.5 py-2 [&_.markdown-content>:last-child]:mb-0!"
              : "w-full min-w-0"
          }
        >
          {body}
        </div>
        {renderDocumentLinks(message)}
        <Show when={!turnTraces().has(message)}>{renderThreadChip(message)}</Show>
        <Show when={actions}>{renderToolbar(message)}</Show>
      </div>
    );
  }

  function toolPreview(message: AIChatMessage): string {
    return formatToolPreview(message, props.messages);
  }

  function collapsedToolInput(message: AIChatMessage): string {
    return formatCollapsedToolInput(message, props.messages);
  }

  function isToolMessageExpanded(key: string): boolean {
    return expandedToolMessages().has(key);
  }

  function toggleToolMessageExpanded(key: string) {
    const next = new Set(expandedToolMessages());
    if (next.has(key)) next.delete(key);
    else next.add(key);
    setExpandedToolMessages(next);
  }

  const chevron = (open: boolean) => (
    <Icon
      class={`h-3.5 w-3.5 shrink-0 text-ink-subtle transition-transform ${open ? "rotate-90" : ""}`}
      name="chevron-right-small"
    />
  );

  function renderToolOutput(message: AIChatMessage) {
    return (
      <pre class="mx-2 mb-2 max-h-80 overflow-auto whitespace-pre-wrap rounded-control bg-surface-sunken0/10 px-2.5 py-2 font-mono text-ink-muted text-ui-xs leading-relaxed">
        <For each={toolPreview(message).split("\n")}>
          {(line) => (
            <div
              classList={{
                "text-ink-subtle": line.startsWith("$"),
                "text-danger-text": line.startsWith("stderr:"),
              }}
            >
              {line || " "}
            </div>
          )}
        </For>
      </pre>
    );
  }

  function renderToolRow(message: AIChatMessage, key: string) {
    const open = () => isToolMessageExpanded(key);
    return (
      <div class="min-w-0">
        <button
          type="button"
          class="flex w-full min-w-0 items-center gap-2 rounded-card px-2 py-1.5 text-left transition-colors hover:bg-surface-sunken0/5"
          onClick={() => toggleToolMessageExpanded(key)}
        >
          <Icon
            class="h-3.5 w-3.5 shrink-0 text-ink-subtle"
            name={toolIcon(message.toolName)}
          />
          <span class="shrink-0 font-medium text-ink text-ui-sm">
            {toolLabel(message.toolName)}
          </span>
          <span class="min-w-0 flex-1 truncate font-mono text-ink-subtle text-ui-xs">
            {collapsedToolInput(message)}
          </span>
          <Show when={message.isError}>
            <Icon class="h-3.5 w-3.5 shrink-0 text-danger-text" name="cancel" />
          </Show>
          {chevron(open())}
        </button>
        <Show when={open()}>{renderToolOutput(message)}</Show>
      </div>
    );
  }

  function renderThought(message: AIChatMessage) {
    return (
      <div class="flex min-w-0 gap-2 px-2 py-1.5">
        <Icon class="mt-0.5 h-3.5 w-3.5 shrink-0 text-ink-subtle" name="thinking" />
        <pre class="thinking-content max-h-48 min-w-0 flex-1 overflow-y-auto whitespace-pre-wrap font-sans text-ink-subtle text-ui-sm leading-relaxed">
          {message.content}
        </pre>
      </div>
    );
  }

  function renderTrace(trace: () => TurnTrace) {
    const failed = () => trace().items.filter(({ message }) => message.isError).length;
    const open = () => isToolMessageExpanded(trace().key);
    const copied = () => copiedTraceKey() === trace().key;
    const icon = () => {
      const tool = trace().items.find(({ message }) => message.role === "tool");
      return tool ? toolIcon(tool.message.toolName) : "thinking";
    };
    return (
      <div class="group/run min-w-0">
        <div class="flex min-w-0 items-center">
          <button
            type="button"
            aria-expanded={open()}
            class="flex min-w-0 items-center gap-1.5 rounded-control border border-line px-2.5 pointer-coarse:py-2 py-1 text-left text-ink-subtle text-ui-xs transition-colors hover:border-line-strong hover:bg-surface-hover"
            onClick={() => toggleToolMessageExpanded(trace().key)}
          >
            <Icon class="h-3.5 w-3.5 shrink-0" name={icon()} />
            <span class="min-w-0 truncate">{describeTrace(trace())}</span>
            <Show when={failed()}>
              <span class="shrink-0 font-medium text-danger-text">
                · {failed()} failed
              </span>
            </Show>
            <span class="shrink-0">
              · {formatTime(trace().items.at(-1)?.message.timestamp ?? 0, lang)} ·
            </span>
            <span class="shrink-0 font-medium text-ink">Inspect</span>
            {chevron(open())}
          </button>
          <IconButton
            class="ml-1 h-6 w-6 shrink-0 text-ink-subtle opacity-0 pointer-coarse:opacity-100 transition-opacity focus-visible:opacity-100 group-hover/run:opacity-100 [&_.svg-icon]:h-3.5 [&_.svg-icon]:w-3.5"
            icon={copied() ? "confirmation" : "copy"}
            label={copied() ? "Copied!" : "Copy turn"}
            tooltipPos="top"
            onClick={() => void copyTrace(trace())}
          />
        </div>
        <Show when={open()}>
          <div class="mt-1.5 overflow-hidden rounded-panel border border-line bg-surface p-1">
            <Index each={trace().items}>
              {(item) => (
                <Show
                  when={item().message.role === "tool"}
                  fallback={renderThought(item().message)}
                >
                  {renderToolRow(item().message, item().key)}
                </Show>
              )}
            </Index>
          </div>
        </Show>
      </div>
    );
  }

  function turnMessagesFor(anchor: AIChatMessage): AIChatMessage[] {
    const index = props.messages.indexOf(anchor);
    if (index < 0) return [];
    let start = index;
    while (start > 0 && props.messages[start].role !== "user") start--;
    let end = index + 1;
    while (end < props.messages.length && props.messages[end].role !== "user") end++;
    return props.messages.slice(start, end);
  }

  async function copyTrace(trace: TurnTrace) {
    const anchor = trace.items[0]?.message;
    if (!anchor) return;
    if (!(await copyToClipboard(formatTurnForClipboard(turnMessagesFor(anchor))))) {
      return;
    }
    setCopiedTraceKey(trace.key);
    if (clearCopiedTraceTimer !== null) {
      clearTimeout(clearCopiedTraceTimer);
    }
    clearCopiedTraceTimer = setTimeout(() => {
      setCopiedTraceKey(null);
      clearCopiedTraceTimer = null;
    }, 2000);
  }

  async function copyAssistantMessage(message: AIChatMessage) {
    if (!(await copyToClipboard(message.content))) return;
    setCopiedAssistantMessageTimestamp(message.timestamp);
    if (clearCopiedAssistantMessageTimer !== null) {
      clearTimeout(clearCopiedAssistantMessageTimer);
    }
    clearCopiedAssistantMessageTimer = setTimeout(() => {
      setCopiedAssistantMessageTimestamp(null);
      clearCopiedAssistantMessageTimer = null;
    }, 2000);
  }

  function isNearBottom(): boolean {
    if (!messagesContainer) return true;
    return (
      messagesContainer.scrollHeight -
        messagesContainer.scrollTop -
        messagesContainer.clientHeight <
      80
    );
  }

  let lastScrollTop = 0;
  const [loadingOlder, setLoadingOlder] = createSignal(false);
  const [showLoadingOlder, setShowLoadingOlder] = createSignal(false);

  createEffect(() => {
    if (!loadingOlder()) {
      setShowLoadingOlder(false);
      return;
    }
    const timer = setTimeout(() => setShowLoadingOlder(true), 150);
    onCleanup(() => clearTimeout(timer));
  });

  async function loadOlderFromScroll() {
    const loadOlder = props.onLoadOlder; // solid-reactivity-ok: handler, re-reads per call
    const container = messagesContainer;
    if (!loadOlder || !container || loadingOlder()) return;

    setLoadingOlder(true);
    // Earlier messages can take over a turn's trace, so its row is no fixed point.
    const anchor = container.querySelector<HTMLElement>(
      ".message-row:not(.message-trace)",
    );
    const anchorTop = anchor?.getBoundingClientRect().top;
    try {
      await loadOlder();
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      if (anchor && anchorTop !== undefined) {
        const moved = anchor.getBoundingClientRect().top - anchorTop;
        if (moved !== 0) {
          container.scrollTop += moved;
        }
      }
      lastScrollTop = container.scrollTop;
    } catch {
    } finally {
      setLoadingOlder(false);
    }
  }

  createEffect(() => {
    props.messages.length;
    loadingOlder();
    if (!messagesContainer || loadingOlder() || !props.onLoadOlder) return;
    if (
      messagesContainer.scrollHeight <=
      messagesContainer.clientHeight + LOAD_OLDER_THRESHOLD
    ) {
      void loadOlderFromScroll();
    }
  });

  function onMessagesScroll() {
    const container = messagesContainer;
    if (!container) return;

    const current = container.scrollTop;
    const scrollingUp = current < lastScrollTop;
    lastScrollTop = current;
    const nearBottom = isNearBottom();
    const byUser = Date.now() - lastUserScrollAt < 500;
    // Layout changes can move scrollTop without the user touching the chat.
    // Only let an actual user scroll stop us from following the bottom.
    if (nearBottom) {
      setShouldFollowMessages(true);
    } else if (byUser) {
      setShouldFollowMessages(false);
    } else if (shouldFollowMessages()) {
      container.scrollTop = container.scrollHeight;
      lastScrollTop = container.scrollTop;
      return;
    }
    if (scrollingUp && byUser && current < LOAD_OLDER_THRESHOLD) {
      void loadOlderFromScroll();
    }
  }

  function scheduleScrollToBottom() {
    if (!shouldFollowMessages() || scrollAnimationFrame !== null) return;
    scrollAnimationFrame = requestAnimationFrame(() => {
      scrollAnimationFrame = null;
      if (!shouldFollowMessages() || !messagesContainer) return;
      messagesContainer.scrollTop = messagesContainer.scrollHeight;
    });
  }

  function scrollToBottom() {
    setShouldFollowMessages(true);
    scheduleScrollToBottom();
  }

  function scrollToBottomIfFollowing() {
    if (!shouldFollowMessages()) return;
    scheduleScrollToBottom();
    // Replacing the message list can briefly shrink the content and leave the
    // scroll position behind, even though we were following the bottom. Pin it
    // again once the new rows have settled.
    if (settleAnimationFrame !== null) cancelAnimationFrame(settleAnimationFrame);
    settleAnimationFrame = requestAnimationFrame(() => {
      settleAnimationFrame = requestAnimationFrame(() => {
        settleAnimationFrame = null;
        const container = messagesContainer;
        if (!container) return;
        container.scrollTop = container.scrollHeight;
        lastScrollTop = container.scrollTop;
        setShouldFollowMessages(true);
      });
    });
  }

  function scrollThinkingToBottom() {
    requestAnimationFrame(() => {
      if (!messagesContainer) return;
      const pres = messagesContainer.querySelectorAll(".thinking-content");
      if (!pres.length) return;
      const lastPre = pres[pres.length - 1] as HTMLElement;
      lastPre.scrollTop = lastPre.scrollHeight;
      scrollToBottomIfFollowing();
    });
  }

  onCleanup(() => {
    if (scrollAnimationFrame !== null) cancelAnimationFrame(scrollAnimationFrame);
    if (settleAnimationFrame !== null) cancelAnimationFrame(settleAnimationFrame);
    if (clearCopiedAssistantMessageTimer !== null) {
      clearTimeout(clearCopiedAssistantMessageTimer);
    }
  });

  props.ref?.({ scrollToBottom, scrollToBottomIfFollowing, scrollThinkingToBottom });

  onMount(() => {
    const follow = () => scrollToBottomIfFollowing();
    const noteUserScroll = () => {
      lastUserScrollAt = Date.now();
    };
    const openMention = (event: Event) => {
      if (!props.onOpenDocument) return;
      event.preventDefault();
      props.onOpenDocument((event as CustomEvent<ChatDocumentRef>).detail);
    };
    messagesContainer?.addEventListener("document-mention-open", openMention);
    messagesContainer?.addEventListener("load", follow, true);
    messagesContainer?.addEventListener("loadedmetadata", follow, true);
    messagesContainer?.addEventListener("wheel", noteUserScroll, { passive: true });
    messagesContainer?.addEventListener("touchstart", noteUserScroll, { passive: true });
    messagesContainer?.addEventListener("pointerdown", noteUserScroll);
    const resize = new ResizeObserver(follow);
    if (messagesContent) resize.observe(messagesContent);
    lastScrollTop = messagesContainer?.scrollTop ?? 0;
    onCleanup(() => {
      resize.disconnect();
      messagesContainer?.removeEventListener("document-mention-open", openMention);
      messagesContainer?.removeEventListener("load", follow, true);
      messagesContainer?.removeEventListener("loadedmetadata", follow, true);
      messagesContainer?.removeEventListener("wheel", noteUserScroll);
      messagesContainer?.removeEventListener("touchstart", noteUserScroll);
      messagesContainer?.removeEventListener("pointerdown", noteUserScroll);
    });
  });

  return (
    <div
      ref={messagesContainer}
      class="messages-container group/messages flex-1 overflow-y-auto"
      data-following={shouldFollowMessages() ? "" : undefined}
      onScroll={onMessagesScroll}
    >
      {}
      {}
      <Show when={showLoadingOlder()}>
        <div class="pointer-events-none sticky top-2 z-20 flex h-0 justify-center">
          <span class="mt-1 flex items-center gap-1.5 rounded-full border border-line bg-surface/95 px-2.5 py-1 font-medium text-ink-subtle text-ui-xs shadow-xs backdrop-blur">
            <Icon class="h-3 w-3 animate-spin" name="spinner" />
            Loading earlier messages…
          </span>
        </div>
      </Show>
      <div
        ref={messagesContent}
        class="mx-auto flex min-h-full w-full max-w-[48rem] flex-col pt-6 pb-8 max-md:px-2"
      >
        <Show when={props.messages.length === 0 && showLoading()}>
          <div class="flex flex-1 flex-col items-center justify-center gap-2 text-ink-subtle">
            <Icon class="h-5 w-5 animate-spin" name="spinner" />
            <span class="text-ui-sm">Loading messages…</span>
          </div>
        </Show>
        <Show when={props.error && props.messages.length === 0}>
          <div class="flex flex-1 flex-col items-center justify-center gap-2 px-6 text-center">
            <p class="font-medium text-ink text-ui-lg">Couldn't load messages</p>
            <p class="max-w-md text-ink-subtle text-ui-sm">{props.error}</p>
            <Show when={props.onRetry}>
              <button
                type="button"
                class="mt-1 rounded-card bg-accent px-3 py-1.5 font-medium text-ui-sm text-white transition-colors hover:bg-accent-hover"
                onClick={() => props.onRetry?.()}
              >
                Try again
              </button>
            </Show>
          </div>
        </Show>
        <Show
          when={
            props.messages.length === 0 &&
            !props.isGenerating &&
            !props.loading &&
            !props.error
          }
        >
          <div class="flex flex-1 flex-col items-center justify-center gap-3 text-center">
            <div class="flex h-10 w-10 items-center justify-center rounded-full bg-accent-soft">
              <Show
                when={props.bot?.avatar}
                fallback={<Icon class="h-5 w-5 text-accent-text" name="agent-chat" />}
              >
                <span class="text-size-large">{props.bot?.avatar}</span>
              </Show>
            </div>
            <div>
              <p class="font-medium text-ink text-ui-lg">{props.emptyTitle}</p>
              <p class="mt-1 text-ink-subtle text-ui-sm">{props.emptyHint}</p>
            </div>
          </div>
        </Show>
        <Show when={props.sessionStartedAt}>
          <div class="text-center text-ink-subtle text-ui-xs">
            {formatSessionStartTime(props.sessionStartedAt, lang)}
          </div>
        </Show>
        <Show when={rows().length > 0 && !props.onLoadOlder}>
          <div class="flex flex-col items-center gap-2 pt-6 text-center">
            <BotAvatar
              avatar={props.bot?.avatar ?? null}
              class="h-10 w-10 rounded-full text-size-large"
            />
            <span class="font-medium text-ink-muted text-ui">Start of chat</span>
          </div>
        </Show>
        <For each={rows()}>
          {(message) => (
            <>
              <Show when={dayStarts().get(message)}>
                {(day) => (
                  <div class="mt-8 flex items-center gap-3 px-4 text-ink-subtle text-ui-xs first:mt-0">
                    <span class="h-px flex-1 bg-line" />
                    {formatDate(day(), lang)}
                    <span class="h-px flex-1 bg-line" />
                  </div>
                )}
              </Show>
              <div
                class="message-row"
                classList={{
                  "message-trace": turnTraces().has(message),
                  "animate-message-slide-in": message.seq === undefined,
                  // Earlier days step back until the reader scrolls up to them.
                  "transition-opacity duration-300 group-data-following/messages:not-hover:opacity-50":
                    message.timestamp < latestDay(),
                }}
              >
                <Show when={message.role === "system"}>
                  <div class="mt-4 text-center text-ink-subtle text-ui-sm">
                    {message.content}
                  </div>
                </Show>

                <Show when={message.role === "status"}>
                  {renderRow(
                    message,
                    <div class="my-1 rounded-control border border-line bg-surface-sunken px-3 py-2">
                      <div class="mb-1 font-medium text-ink-subtle text-ui-xs">
                        Agent log
                      </div>
                      <pre class="whitespace-pre-wrap font-mono text-ink-muted text-ui-xs leading-relaxed">
                        {message.content}
                      </pre>
                    </div>,
                    false,
                  )}
                </Show>

                <Show when={message.role === "thinking" && !turnTraces().has(message)}>
                  {renderRow(
                    message,
                    <pre class="thinking-content max-h-48 overflow-y-auto whitespace-pre-wrap border-line border-l-2 pl-3 font-sans text-ink-subtle text-ui-sm leading-relaxed">
                      {message.content}
                    </pre>,
                    false,
                  )}
                </Show>

                <Show when={message.role === "assistant"}>
                  {renderRow(
                    message,
                    <Show
                      when={!message.stopped}
                      fallback={
                        <div class="text-ink-subtle text-ui-sm">{message.content}</div>
                      }
                    >
                      <MarkdownContent
                        content={message.content}
                        class={`text-ui-lg leading-relaxed ${message.isError ? "text-danger-text" : "text-ink"}`}
                      />
                    </Show>,
                    true,
                  )}
                </Show>

                <Show
                  when={
                    message.role === "proposal" && props.roleProposals && message.proposal
                      ? { proposal: message.proposal, proposals: props.roleProposals }
                      : undefined
                  }
                >
                  {(shown) =>
                    renderRow(
                      message,
                      <RoleProposal
                        proposal={shown().proposal}
                        proposals={shown().proposals}
                        nameOf={(id) =>
                          (id ? props.authorOf?.(id)?.name : undefined) ?? "Someone"
                        }
                      />,
                      false,
                    )
                  }
                </Show>

                <Show when={message.role === "approval" && message.approval}>
                  {(approval) =>
                    renderRow(
                      message,
                      <ApprovalCard
                        approval={approval()}
                        onDecide={props.onDecideApproval}
                      />,
                      false,
                    )
                  }
                </Show>

                <Show
                  when={
                    message.role === "connect" && props.connections && message.connect
                      ? { request: message.connect, connections: props.connections }
                      : undefined
                  }
                >
                  {(shown) =>
                    renderRow(
                      message,
                      <ConnectCard
                        label={shown().request.label}
                        person={
                          props.authorOf?.(shown().request.userId)?.name ?? "Someone"
                        }
                        status={shown().connections.status(shown().request)}
                        error={shown().connections.error(shown().request)}
                        onConnect={() => shown().connections.connect(shown().request)}
                      />,
                      false,
                    )
                  }
                </Show>

                <Show when={message.role === "task" && message.task}>
                  {(task) => renderRow(message, renderTask(task()), false)}
                </Show>

                <Show when={turnTraces().get(message)}>
                  {(trace) => renderRow(message, renderTrace(trace), false)}
                </Show>

                <Show when={message.role === "user"}>
                  <Show
                    when={internalAuthorOf(message)}
                    fallback={renderRow(
                      message,
                      <div class="text-ink">{renderUserContent(message)}</div>,
                      true,
                    )}
                  >
                    {(author) => renderInternalRow(message, author())}
                  </Show>
                </Show>
              </div>
            </>
          )}
        </For>
        <Show when={props.status}>
          <div
            class="mt-5 flex items-center gap-2 px-4 text-ink text-ui-lg"
            role="status"
            aria-live="polite"
          >
            <Icon class="h-3.5 w-3.5 shrink-0 animate-spin text-accent" name="spinner" />
            <span class="min-w-0 flex-1 truncate">{props.status}…</span>
            <button
              type="button"
              class="shrink-0 rounded-control px-2 py-1 text-ink-muted text-ui-sm transition-colors hover:bg-surface-hover hover:text-ink"
              onClick={() => props.onStop?.()}
            >
              Cancel
            </button>
          </div>
        </Show>
      </div>

      {}
      <ContextMenu
        ref={(trigger) => {
          menuTrigger = trigger;
        }}
        ariaLabel="Message actions"
        placements="bottom-start,top-start"
        class="contents"
        trigger={
          <span
            slot="trigger"
            aria-hidden="true"
            class="pointer-events-none fixed h-px w-px"
            style={{ left: `${menu()?.x ?? 0}px`, top: `${menu()?.y ?? 0}px` }}
          />
        }
      >
        <Show when={menu()}>
          {(open) => (
            <>
              <Show when={!hasCaption(open().message)}>
                <div class="px-3 py-1 text-ink-subtle text-ui-xs">
                  {formatTime(open().message.timestamp, lang)}
                </div>
              </Show>
              <For each={messageActions(open().message)}>
                {(action) => (
                  <ContextMenuItem
                    onClick={() => {
                      menuTrigger?.hide();
                      action.run();
                    }}
                  >
                    <Icon name={action.icon} class="h-4 w-4 flex-none" />
                    <span class="text-ink">{action.label}</span>
                  </ContextMenuItem>
                )}
              </For>
            </>
          )}
        </Show>
      </ContextMenu>
    </div>
  );
}
