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
import type { RoleChange, RoleProposalStatus } from "#composeables/useChatSession.ts";
import { useLocale } from "#composeables/useTranslation.ts";
import { highlightStaticCodeBlocks } from "#editor/prism.ts";
import { withTransformParams } from "#files/transformUrl.ts";
import { formatTime } from "#utils/dateFormat.ts";
import { renderMessageMarkdown } from "#utils/markdown.ts";
import { formatFileSize } from "#utils/utils.ts";
import { ContextMenu, type ContextMenuHandle } from "./ContextMenu.tsx";
import { ContextMenuItem } from "./ContextMenuItem.tsx";
import { Icon, type IconName } from "./Icon.tsx";
import { IconButton } from "./IconButton.tsx";
import "./AvatarElement.ts";

export interface AIChatMessagesHandle {
  scrollToBottom: () => void;
  scrollToBottomIfFollowing: () => void;
  scrollThinkingToBottom: () => void;
}

interface Props {
  messages: AIChatMessage[];
  isGenerating: boolean;
  loading?: boolean;
  error?: string | null;
  onRetry?: () => void;
  sessionStartedAt: number | null;
  ref?: (handle: AIChatMessagesHandle) => void;
  emptyTitle: string;
  emptyHint: string;
  authorOf?: (authorId: string) => ChatAuthor | undefined;
  bot?: { name: string; avatar: string | null };
  threadOf?: (seq: number) => { messageCount?: number } | undefined;
  onOpenThread?: (seq: number) => void;
  canRevert?: (message: AIChatMessage) => boolean;
  onRevert?: (seq: number) => void;
  documentHref?: (document: ChatDocumentRef) => string;
  onOpenDocument?: (document: ChatDocumentRef) => void;
  onLoadOlder?: () => Promise<void>;
  roleProposals?: RoleProposals;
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

  if (
    message.toolName === "get_document" ||
    message.toolName === "get_current_document"
  ) {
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

type ToolRun = {
  key: string;
  items: Array<{ message: AIChatMessage; key: string }>;
};

function groupToolRuns(messages: readonly AIChatMessage[]): Map<AIChatMessage, ToolRun> {
  const runs = new Map<AIChatMessage, ToolRun>();
  let run: ToolRun | null = null;
  for (const [index, message] of messages.entries()) {
    if (message.role !== "tool") {
      run = null;
      continue;
    }
    if (message.toolPhase === "call") continue;
    const key = getToolMessageKey(message, index);
    run ??= { key: `run:${key}`, items: [] };
    run.items.push({ message, key });
    runs.set(message, run);
  }
  return runs;
}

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

function describeToolRun(run: ToolRun): string {
  const counts = new Map<string, number>();
  for (const { message } of run.items) {
    const name = message.toolName ?? "";
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return [...counts].map(([name, count]) => describeToolCalls(name, count)).join(", ");
}

export function BotAvatar(props: { avatar: string | null; class?: string }) {
  return (
    <span
      class={`flex shrink-0 items-center justify-center bg-primary-500/10 text-primary-700 ${props.class ?? "h-5 w-5 rounded-md text-size-small"}`}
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

function MarkdownContent(props: { content: string; class?: string }) {
  let element: HTMLDivElement | undefined;
  createEffect(() => {
    const html = renderMessageMarkdown(props.content);
    if (!element) return;
    element.innerHTML = html;
    decorateCodeBlocks(element);
    void highlightStaticCodeBlocks(element);
  });
  return <div ref={element} class={`markdown-content ${props.class ?? ""}`} />;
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
    class: "bg-amber-500/15 text-amber-700 dark:text-amber-400",
  },
  applied: {
    label: "Applied",
    class: "bg-green-500/15 text-green-700 dark:text-green-400",
  },
  outdated: { label: "Outdated", class: "bg-neutral-500/15 text-neutral-600" },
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
    <div class="my-1.5 overflow-hidden rounded-xl border border-neutral-200 bg-neutral-10 shadow-xs">
      <div class="flex items-start gap-3 p-3">
        <span class="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-primary-500/10 text-primary-600">
          <Icon class="h-4 w-4" name="edit-entry" />
        </span>
        <div class="min-w-0 flex-1">
          <div class="flex items-center gap-2">
            <span class="font-semibold text-neutral-900 text-size-small">
              Role update
            </span>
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
              <p class="mt-1 text-neutral-500 text-size-extra-small">
                Applied by {props.nameOf(applied().by)} · {formatTime(applied().at, lang)}
              </p>
            )}
          </Show>
          <Show when={status() === "outdated"}>
            <p class="mt-1 text-neutral-500 text-size-extra-small">
              The role changed since this was proposed.
            </p>
          </Show>
        </div>
        <Show when={!settled()}>
          <Show
            when={props.proposals.apply}
            fallback={
              <span class="shrink-0 self-center text-neutral-500 text-size-extra-small">
                Waiting for an editor
              </span>
            }
          >
            {(run) => (
              <button
                type="button"
                disabled={pending()}
                class="shrink-0 self-center rounded-lg bg-primary-600 px-3 py-1.5 font-medium text-size-small text-white shadow-xs transition-colors hover:bg-primary-700 disabled:opacity-60"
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
            class="flex w-full items-center gap-1 border-neutral-100 border-t px-3 py-2 text-neutral-500 text-size-extra-small transition-colors hover:bg-neutral-500/5 hover:text-neutral-800"
            onClick={() => setShowChanges(true)}
          >
            <Icon class="h-3 w-3" name="chevron-right-small" />
            Show changes
          </button>
        }
      >
        <div class="max-h-64 overflow-auto whitespace-pre-wrap border-neutral-100 border-t bg-neutral-50 px-4 py-3 text-neutral-700 text-size-small leading-relaxed">
          <For each={props.proposals.changes(props.proposal)}>
            {(part) => (
              <Show when={part.kind !== "same"} fallback={<span>{part.text}</span>}>
                <Show
                  when={part.kind === "add"}
                  fallback={
                    <del class="text-neutral-500 line-through decoration-red-500/70">
                      {part.text}
                    </del>
                  }
                >
                  <ins class="rounded bg-green-500/15 px-0.5 text-green-700 no-underline dark:text-green-400">
                    {part.text}
                  </ins>
                </Show>
              </Show>
            )}
          </For>
        </div>
      </Show>

      <Show when={error()}>
        <p class="border-neutral-100 border-t px-3 py-2 text-red-600 text-size-small">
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
    <div class="mt-1.5 flex flex-wrap items-center gap-1.5 text-size-extra-small">
      <For each={shown()}>
        {(field) => (
          <span
            class="inline-flex max-w-full items-center gap-1 rounded-md bg-neutral-500/10 px-1.5 py-0.5"
            title={`${field.label}: ${field.value}`}
          >
            <span class="shrink-0 text-neutral-500">{field.label}</span>
            <span class="truncate font-medium text-neutral-800">{field.value}</span>
          </span>
        )}
      </For>
      <Show when={hidden() > 0}>
        <button
          type="button"
          class="rounded-md px-1.5 py-0.5 text-neutral-500 hover:bg-neutral-500/10 hover:text-neutral-800"
          onClick={() => setExpanded(true)}
        >
          +{hidden()} more
        </button>
      </Show>
      <Show when={props.quiet}>
        <span class="text-neutral-400">No reply needed</span>
      </Show>
    </div>
  );
}

const GROUP_GAP_MS = 7 * 60_000;

const LOAD_OLDER_THRESHOLD = 160;
const LONG_PRESS_MS = 500;
const LONG_PRESS_SLOP = 10;

type MessageAction = { icon: IconName; label: string; run: () => void };

export function AIChatMessages(props: Props) {
  const lang = useLocale();
  let messagesContainer: HTMLDivElement | undefined;
  let messagesContent: HTMLDivElement | undefined;
  const [shouldFollowMessages, setShouldFollowMessages] = createSignal(true);
  const [expandedToolMessages, setExpandedToolMessages] = createSignal(new Set<string>());
  const [copiedAssistantMessageTimestamp, setCopiedAssistantMessageTimestamp] =
    createSignal<number | null>(null);
  const [showLoading, setShowLoading] = createSignal(false);

  let scrollAnimationFrame: number | null = null;
  let settleAnimationFrame: number | null = null;
  let lastUserScrollAt = 0;
  let clearCopiedAssistantMessageTimer: ReturnType<typeof setTimeout> | null = null;

  const toolRuns = createMemo(() => groupToolRuns(props.messages));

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
    if (message.role !== "tool") return true;
    return toolRuns().get(message)?.items[0]?.message === message;
  }

  const groupStarts = createMemo(() => {
    const starts = new Set<AIChatMessage>();
    let author: string | null = null;
    let last = 0;
    for (const message of props.messages) {
      if (!isMessageShown(message)) continue;
      const key =
        message.role === "user"
          ? `user:${message.authorId ?? ""}`
          : message.role === "system" || message.role === "screen"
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
        const earlier = known.get(document.id);
        byId.set(document.id, {
          id: document.id,
          title: document.title ?? earlier?.title,
          slug: document.slug ?? earlier?.slug,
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
      if (message.role === "screen") continue;
      if (message.documents?.length) changed.push(...message.documents);
      if (isMessageShown(message)) anchor = message;
    }
    flush();
    return links;
  });

  function senderOf(message: AIChatMessage): {
    name: string;
    avatar: JSX.Element;
    tag?: string;
  } {
    const botAvatar = (avatar: string | null) => (
      <BotAvatar avatar={avatar} class="h-9 w-9 rounded-full text-size-large" />
    );
    if (message.role !== "user") {
      const bot = props.bot ?? { name: "Assistant", avatar: null };
      return { name: bot.name, avatar: botAvatar(bot.avatar), tag: "Bot" };
    }
    const author = message.authorId ? props.authorOf?.(message.authorId) : undefined;
    return {
      name: author?.name ?? "Someone",
      avatar: (
        <vektor-avatar
          size="36"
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

  function renderInternalRow(message: AIChatMessage, author: ChatAuthor) {
    const scheduled = !!author.bot;
    return (
      <div class="mx-2 my-1 px-2">
        <details class="group/trigger">
          <summary class="flex cursor-pointer list-none items-center gap-2 text-neutral-400 text-size-extra-small">
            <span class="h-px flex-1 bg-neutral-200" />
            <span class="flex items-center gap-1.5 whitespace-nowrap rounded-full px-2 py-0.5 transition-colors hover:bg-neutral-500/5 hover:text-neutral-600">
              <Icon
                class="h-3 w-3 shrink-0 text-neutral-400"
                name={scheduled ? "refresh" : "bolt"}
              />
              <span class="font-medium text-neutral-600">{author.name}</span>
              <span>{scheduled ? "ran a scheduled task" : "posted an event"}</span>
              <span class="text-neutral-300">{formatTime(message.timestamp, lang)}</span>
              <Icon
                class="h-3 w-3 shrink-0 transition-transform group-open/trigger:rotate-90"
                name="chevron-right-small"
              />
            </span>
            <span class="h-px flex-1 bg-neutral-200" />
          </summary>
          <div class="mt-1 rounded-md border border-neutral-200 bg-neutral-50 px-3 py-2 text-size-extra-small leading-relaxed">
            <div class="mb-1 font-medium text-neutral-400">
              {scheduled ? "Trigger prompt" : "Event"}
            </div>
            <pre class="max-h-80 overflow-auto whitespace-pre-wrap font-mono text-neutral-500">
              {message.content}
            </pre>
            <Show when={message.eventFields?.length || message.quiet}>
              <EventFields fields={message.eventFields ?? []} quiet={!!message.quiet} />
            </Show>
          </div>
        </details>
      </div>
    );
  }

  function renderUserContent(message: AIChatMessage) {
    return (
      <>
        <MarkdownContent
          content={message.content}
          class="text-size-medium leading-relaxed"
        />
        <Show when={message.eventFields?.length || message.quiet}>
          <EventFields fields={message.eventFields ?? []} quiet={!!message.quiet} />
        </Show>
        <Show when={message.attachments?.length}>
          <div class="mt-2 mb-1 space-y-1.5">
            <For each={message.attachments}>
              {(attachment) => (
                <div class="max-w-[28rem] overflow-hidden rounded-lg border border-neutral-200 bg-neutral-10 text-size-small">
                  <Show when={attachment.isImage}>
                    <a href={attachment.url} target="_blank" rel="noopener noreferrer">
                      <img
                        src={attachmentPreviewUrl(attachment)}
                        alt={attachment.name}
                        class="block max-h-80 w-full bg-neutral-50 object-contain"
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
                    class="block px-2 py-1.5 transition-colors hover:bg-neutral-50"
                  >
                    <span class="font-medium">{attachment.name}</span>
                    <span class="ml-1 text-neutral-500">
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
    const open = props.onOpenThread;
    const thread = seq === undefined ? undefined : props.threadOf?.(seq);
    if (seq === undefined || !open || !thread?.messageCount) return null;
    return (
      <button
        type="button"
        class="mt-1 flex items-center gap-2 rounded-md border border-neutral-200 bg-neutral-50 px-2.5 py-1.5 text-size-small transition-colors hover:border-neutral-300 hover:bg-neutral-100"
        onClick={() => open(seq)}
      >
        <Icon class="h-3.5 w-3.5 text-neutral-500" name="comment" />
        <span class="font-medium text-primary-700">
          {thread.messageCount === 1 ? "1 reply" : `${thread.messageCount ?? 0} replies`}
        </span>
        <Icon class="h-3 w-3 text-neutral-400" name="chevron-right-small" />
      </button>
    );
  }

  function renderDocumentLinks(message: AIChatMessage) {
    const documents = turnDocuments().get(message);
    if (!documents || !props.documentHref) return null;
    return (
      <div class="mt-1 flex flex-wrap gap-1.5">
        <For each={documents}>
          {(document) => (
            <a
              href={props.documentHref?.(document)}
              onClick={(event) => {
                const open = props.onOpenDocument;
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
              }}
              class="flex min-w-0 max-w-full items-center gap-2 rounded-md border border-neutral-200 bg-neutral-50 px-2.5 py-1.5 text-size-small transition-colors hover:border-neutral-300 hover:bg-neutral-100"
            >
              <Icon class="h-3.5 w-3.5 shrink-0 text-neutral-500" name="document" />
              <span class="min-w-0 truncate font-medium text-primary-700">
                {document.title ?? "Document"}
              </span>
              <Icon
                class="h-3 w-3 shrink-0 text-neutral-400"
                name="chevron-right-small"
              />
            </a>
          )}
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
      ...(seq !== undefined && props.onOpenThread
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
      <div class="absolute top-1 right-2 z-10 flex pointer-coarse:hidden items-center rounded-md bg-neutral-10 opacity-0 shadow-xs ring-1 ring-neutral-500/15 transition-opacity focus-within:opacity-100 group-hover/message:opacity-100">
        <For each={messageActions(message)}>
          {(action) => (
            <IconButton
              class="h-7 w-7 text-neutral-500 [&_.svg-icon]:h-3.5 [&_.svg-icon]:w-3.5"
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
    const sender = () => senderOf(message);
    const press = actions ? longPress(message) : undefined;
    return (
      // biome-ignore lint/a11y/noStaticElementInteractions: the long press is a touch shortcut to the actions the toolbar and menu offer as buttons.
      <div
        class="group/message relative mx-2 flex gap-4 rounded-lg px-2 py-0.5 transition-colors hover:bg-neutral-500/5"
        classList={{
          "mt-4": start(),
          "pointer-coarse:select-none pointer-coarse:[-webkit-touch-callout:none]":
            actions,
        }}
        onTouchStart={press?.onTouchStart}
        onTouchMove={press?.onTouchMove}
        onTouchEnd={press?.onTouchEnd}
        onTouchCancel={press?.onTouchCancel}
        onContextMenu={press?.onContextMenu}
      >
        <div class="w-9 shrink-0">
          <Show
            when={start()}
            fallback={
              <span class="-ml-2 block whitespace-nowrap pt-1 text-right text-[0.6rem] text-neutral-400 opacity-0 group-hover/message:opacity-100">
                {formatTime(message.timestamp, lang)}
              </span>
            }
          >
            <div class="pt-0.5">{sender().avatar}</div>
          </Show>
        </div>
        <div class="min-w-0 flex-1">
          <Show when={start()}>
            <div class="flex items-baseline gap-2">
              <span class="font-semibold text-neutral-900 text-size-medium">
                {sender().name}
              </span>
              <Show when={sender().tag}>
                <span class="rounded bg-primary-500/15 px-1 font-semibold text-[0.6rem] text-primary-700 uppercase">
                  {sender().tag}
                </span>
              </Show>
              <span class="text-neutral-400 text-size-extra-small">
                {formatTime(message.timestamp, lang)}
              </span>
            </div>
          </Show>
          {body}
          {renderThreadChip(message)}
          {renderDocumentLinks(message)}
        </div>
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
      class={`h-3.5 w-3.5 shrink-0 text-neutral-400 transition-transform ${open ? "rotate-90" : ""}`}
      name="chevron-right-small"
    />
  );

  function renderToolOutput(message: AIChatMessage) {
    return (
      <pre class="mx-2 mb-2 max-h-80 overflow-auto whitespace-pre-wrap rounded-md bg-neutral-500/10 px-2.5 py-2 font-mono text-neutral-600 text-size-extra-small leading-relaxed">
        <For each={toolPreview(message).split("\n")}>
          {(line) => (
            <div
              classList={{
                "text-neutral-400": line.startsWith("$"),
                "text-red-600": line.startsWith("stderr:"),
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
          class="flex w-full min-w-0 items-center gap-2 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-neutral-500/5"
          onClick={() => toggleToolMessageExpanded(key)}
        >
          <Icon
            class="h-3.5 w-3.5 shrink-0 text-neutral-400"
            name={toolIcon(message.toolName)}
          />
          <span class="shrink-0 font-medium text-neutral-800 text-size-small">
            {toolLabel(message.toolName)}
          </span>
          <span class="min-w-0 flex-1 truncate font-mono text-neutral-500 text-size-extra-small">
            {collapsedToolInput(message)}
          </span>
          <Show when={message.isError}>
            <Icon class="h-3.5 w-3.5 shrink-0 text-red-600" name="cancel" />
          </Show>
          {chevron(open())}
        </button>
        <Show when={open()}>{renderToolOutput(message)}</Show>
      </div>
    );
  }

  function renderToolRun(run: () => ToolRun) {
    const failed = () => run().items.filter(({ message }) => message.isError).length;
    const open = () => isToolMessageExpanded(run().key);
    return (
      <div class="my-1 min-w-0">
        <button
          type="button"
          class="-ml-1.5 inline-flex max-w-full items-center gap-2 rounded-lg py-1 pr-1.5 pl-1.5 text-left text-neutral-500 text-size-small transition-colors hover:bg-neutral-500/5 hover:text-neutral-700 pointer-coarse:py-2"
          onClick={() => toggleToolMessageExpanded(run().key)}
        >
          <Icon
            class="h-3.5 w-3.5 shrink-0 text-neutral-400"
            name={toolIcon(run().items[0].message.toolName)}
          />
          <span class="min-w-0 truncate font-medium">{describeToolRun(run())}</span>
          <Show when={failed()}>
            <span class="shrink-0 font-medium text-red-600">{failed()} failed</span>
          </Show>
          {chevron(open())}
        </button>
        <Show when={open()}>
          <div class="mt-1 mb-1.5 overflow-hidden rounded-xl border border-neutral-200/70 bg-neutral-10 p-1 shadow-xs">
            <Index each={run().items}>
              {(item) => renderToolRow(item().message, item().key)}
            </Index>
          </div>
        </Show>
      </div>
    );
  }

  async function copyAssistantMessage(message: AIChatMessage) {
    let copied = false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(message.content);
        copied = true;
      }
    } catch {}

    if (!copied) {
      const textarea = document.createElement("textarea");
      textarea.value = message.content;
      textarea.setAttribute("readonly", "");
      textarea.style.cssText = "position:fixed;opacity:0;pointer-events:none";
      document.body.append(textarea);
      textarea.select();
      copied = document.execCommand("copy");
      textarea.remove();
    }

    if (!copied) return;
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
    const loadOlder = props.onLoadOlder;
    const container = messagesContainer;
    if (!loadOlder || !container || loadingOlder()) return;

    setLoadingOlder(true);
    const anchor = container.querySelector<HTMLElement>(".message-row");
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
      class="messages-container flex-1 overflow-y-auto"
      onScroll={onMessagesScroll}
    >
      {}
      {}
      <Show when={showLoadingOlder()}>
        <div class="pointer-events-none sticky top-2 z-20 flex h-0 justify-center">
          <span class="mt-1 flex items-center gap-1.5 rounded-full border border-neutral-200 bg-neutral-10/95 px-2.5 py-1 font-medium text-neutral-500 text-size-extra-small shadow-xs backdrop-blur">
            <Icon class="h-3 w-3 animate-spin" name="spinner" />
            Loading earlier messages…
          </span>
        </div>
      </Show>
      <div
        ref={messagesContent}
        class="mx-auto flex min-h-full w-full max-w-[56rem] flex-col pt-2 pb-4"
      >
        <Show when={props.messages.length === 0 && showLoading()}>
          <div class="flex flex-1 flex-col items-center justify-center gap-2 text-neutral-400">
            <Icon class="h-5 w-5 animate-spin" name="spinner" />
            <span class="text-size-small">Loading messages…</span>
          </div>
        </Show>
        <Show when={props.error && props.messages.length === 0}>
          <div class="flex flex-1 flex-col items-center justify-center gap-2 px-6 text-center">
            <p class="font-medium text-neutral-800 text-size-medium">
              Couldn't load messages
            </p>
            <p class="max-w-md text-neutral-500 text-size-small">{props.error}</p>
            <Show when={props.onRetry}>
              <button
                type="button"
                class="mt-1 rounded-lg bg-primary-600 px-3 py-1.5 font-medium text-size-small text-white transition-colors hover:bg-primary-700"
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
            <div class="flex h-10 w-10 items-center justify-center rounded-full bg-primary-500/10">
              <Show
                when={props.bot?.avatar}
                fallback={<Icon class="h-5 w-5 text-primary-600" name="agent-chat" />}
              >
                <span class="text-size-large">{props.bot?.avatar}</span>
              </Show>
            </div>
            <div>
              <p class="font-medium text-neutral-800 text-size-medium">
                {props.emptyTitle}
              </p>
              <p class="mt-1 text-neutral-500 text-size-small">{props.emptyHint}</p>
            </div>
          </div>
        </Show>
        <Show when={props.sessionStartedAt}>
          <div class="text-center text-neutral-400 text-size-extra-small">
            {formatSessionStartTime(props.sessionStartedAt, lang)}
          </div>
        </Show>
        <For each={props.messages}>
          {(message) => (
            <Show when={isMessageShown(message)}>
              <div
                class="message-row"
                classList={{ "animate-message-slide-in": message.seq === undefined }}
              >
                <Show when={message.role === "system"}>
                  <div class="my-2 text-center text-neutral-500 text-size-small">
                    {message.content}
                  </div>
                </Show>

                <Show when={message.role === "status"}>
                  {renderRow(
                    message,
                    <div class="my-1 rounded-md border border-neutral-200 bg-neutral-50 px-3 py-2">
                      <div class="mb-1 font-medium text-neutral-500 text-size-extra-small">
                        Agent log
                      </div>
                      <pre class="whitespace-pre-wrap font-mono text-neutral-700 text-size-extra-small leading-relaxed">
                        {message.content}
                      </pre>
                    </div>,
                    false,
                  )}
                </Show>

                <Show when={message.role === "thinking"}>
                  {renderRow(
                    message,
                    <details
                      class="group/thinking my-1 border-neutral-200 border-l-2 pl-3"
                      open={message.seq === undefined}
                    >
                      <summary class="flex cursor-pointer list-none items-center gap-1.5 font-medium text-neutral-500 text-size-small hover:text-neutral-800">
                        <Icon class="h-3.5 w-3.5" name="thinking" />
                        Thinking
                        <Icon
                          class="h-3 w-3 transition-transform group-open/thinking:rotate-90"
                          name="chevron-right-small"
                        />
                      </summary>
                      <pre class="thinking-content mt-1 max-h-48 overflow-y-auto whitespace-pre-wrap font-sans text-neutral-500 text-size-small leading-relaxed">
                        {message.content}
                      </pre>
                    </details>,
                    false,
                  )}
                </Show>

                <Show when={message.role === "assistant"}>
                  {renderRow(
                    message,
                    <Show
                      when={!message.stopped}
                      fallback={
                        <div class="text-neutral-400 text-size-small">
                          {message.content}
                        </div>
                      }
                    >
                      <MarkdownContent
                        content={message.content}
                        class={`text-size-medium leading-relaxed ${message.isError ? "text-red-600" : "text-neutral-800"}`}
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

                <Show when={message.role === "tool" && toolRuns().get(message)}>
                  {(run) => renderRow(message, renderToolRun(run), false)}
                </Show>

                <Show when={message.role === "user"}>
                  <Show
                    when={internalAuthorOf(message)}
                    fallback={renderRow(
                      message,
                      <div class="text-neutral-800">{renderUserContent(message)}</div>,
                      true,
                    )}
                  >
                    {(author) => renderInternalRow(message, author())}
                  </Show>
                </Show>
              </div>
            </Show>
          )}
        </For>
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
            <For each={messageActions(open().message)}>
              {(action) => (
                <ContextMenuItem
                  onClick={() => {
                    menuTrigger?.hide();
                    action.run();
                  }}
                >
                  <Icon name={action.icon} class="h-4 w-4 flex-none" />
                  <span class="text-neutral-900">{action.label}</span>
                </ContextMenuItem>
              )}
            </For>
          )}
        </Show>
      </ContextMenu>
    </div>
  );
}
