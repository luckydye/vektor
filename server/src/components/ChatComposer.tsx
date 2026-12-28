import { createEffect, createSignal, onCleanup, onMount } from "solid-js";
import type { SpaceMember } from "#api/ApiClient.ts";
import { api } from "#api/client.ts";
import { useQueryClient } from "#composeables/query.ts";
import type { ChatAttachment } from "#composeables/useAIChat.ts";
import { referenceUploadsQueryKey } from "#composeables/useReferenceUploads.ts";
import { useToast } from "#composeables/useToast.ts";
import { type UploadResult, useUploads } from "#composeables/useUploads.ts";
import { config } from "#config";
import { propertyValueToText } from "#documents/properties.ts";
import { Dictation, webSpeechAvailable } from "#transcribe/dictation.ts";
import type {
  ComposerDraftInput,
  ComposerSendDetail,
  HearthComposer,
  MentionSources,
} from "./composer/index.js";

/**
 * Vektor's wrapper around the `hearth-composer` custom element.
 *
 * The element owns the editor, uploads, queue and drafts; this file only
 * supplies Vektor's theme, mention sources, the upload endpoint and the
 * mapping from composer attachments to chat attachments (which need the
 * storage key, while the composer only knows the URL).
 */

const VISION_IMAGE_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp",
]);

const sourcesBySpace = new Map<string, Promise<MentionSources>>();

async function loadMentionSources(spaceId: string): Promise<MentionSources> {
  let pending = sourcesBySpace.get(spaceId);
  if (!pending) {
    pending = (async () => {
      const [members, documents] = await Promise.all([
        api.spaceMembers.get(spaceId).catch(() => [] as SpaceMember[]),
        api.documents
          .get(spaceId, { limit: 500 })
          .then((response) => response.documents)
          .catch(() => []),
      ]);

      return {
        people: members
          .filter((member) => Boolean(member.user?.name))
          .map((member) => ({
            id: member.user?.email || member.userId || "",
            name: member.user?.name ?? "",
            handle: member.user?.email,
            meta: member.role,
            kind: member.groupId ? "group" : undefined,
          })),
        documents: documents.map((document) => {
          const title = document.properties?.title;
          return {
            id: document.id,
            title: title ? propertyValueToText(title) : "Untitled",
            type: document.type ?? undefined,
            meta: document.slug,
          };
        }),
      };
    })().catch((error) => {
      sourcesBySpace.delete(spaceId);
      throw error;
    });
    sourcesBySpace.set(spaceId, pending);
  }
  return pending;
}

/** Attachment keys are the tail of the upload URL (`/uploads/<key>`). */
function keyFromUrl(url: string): string | null {
  const match = /\/uploads\/(.+)$/.exec(url);
  return match?.[1] ? decodeURIComponent(match[1]) : null;
}

/**
 * Composer attachments are inline pills that serialize to `[name](file:id)`.
 * Chat messages show attachments as their own chips, so keep the label but
 * drop the reference the message renderer cannot resolve.
 */
function stripFileReferences(markdown: string): string {
  return markdown
    .replace(/\[([^\]]+)\]\(file:[^)]+\)/g, "$1")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

function applyTheme(element: HearthComposer): void {
  const set = (name: string, value: string) => element.style.setProperty(name, value);

  set("--hc-accent", "var(--color-primary-600)");
  set("--hc-accent-2", "var(--color-primary-600)");
  set("--hc-accent-ink", "#ffffff");
  set("--hc-bg", "var(--color-neutral-15)");
  set("--hc-bg-2", "var(--color-neutral-25)");
  set("--hc-text", "var(--color-neutral-800)");
  set("--hc-muted", "var(--color-neutral-500)");
  set("--hc-faint", "var(--color-neutral-400)");
  set("--hc-border", "color-mix(in srgb, var(--color-neutral-900) 12%, transparent)");
  set(
    "--hc-border-strong",
    "color-mix(in srgb, var(--color-neutral-900) 22%, transparent)",
  );
  set("--hc-danger", "#dc2626");
  set("--hc-good", "#16a34a");
}

export interface ComposerPayload {
  markdown: string;
  attachments: Array<ChatAttachment & { url: string }>;
}

export interface ChatComposerHandle {
  focus(): void;
  setContent(content: ComposerDraftInput, options?: { focus?: boolean }): void;
  addFiles(files: File[]): void;
  clear(): void;
  el(): HTMLElement | null;
}

interface Props {
  placeholder?: string;
  readonly?: boolean;
  readonlyText?: string;
  generating?: boolean;
  persistKey?: string;
  spaceId?: string;
  mode?: "channel" | "bot";
  /** Stacked, tight comment-style composer instead of the single-line pill. */
  compact?: boolean;
  /** Keeps the buttons on touch screens, where an idle composer is otherwise a bare bar. */
  expanded?: boolean;
  /** `enter` sends on Enter; `mod+enter` keeps Enter for newlines. */
  submitKey?: "enter" | "mod+enter";
  allowAttachments?: boolean;
  /** Show the dictation button; only does anything when the deployment has a transcriber. */
  dictation?: boolean;
  /** Hide this document from the @ menu (comments on it). */
  excludeDocumentId?: string;
  /** Reference ID (e.g. chat session or document) to link uploaded files to. */
  referenceId?: string;
  onSubmit: (payload: ComposerPayload) => void;
  onStop?: () => void;
  ref?: (handle: ChatComposerHandle) => void;
}

export function ChatComposer(props: Props) {
  let host: HTMLDivElement | undefined;
  const [element, setElement] = createSignal<HearthComposer | null>(null);
  const { uploadFile } = useUploads();
  const queryClient = useQueryClient();
  const uploaded = new Map<string, UploadResult>();

  function toChatAttachment(attachment: {
    name: string;
    size: number;
    type?: string;
    url?: string | null;
  }): (ChatAttachment & { url: string }) | null {
    const url = attachment.url;
    if (!url) return null;
    const key = uploaded.get(url)?.key ?? keyFromUrl(url);
    if (!key) return null;
    const type = attachment.type || "";
    return {
      key,
      url,
      name: attachment.name,
      type,
      size: attachment.size,
      isImage: VISION_IMAGE_TYPES.has(type),
    };
  }

  const handle: ChatComposerHandle = {
    focus: () => element()?.focus(),
    setContent: (content, options) => element()?.setContent(content, options),
    addFiles: (files) => element()?.addFiles(files),
    clear: () => element()?.clear(),
    el: () => element() ?? null,
  };

  onMount(() => {
    let disposed = false;
    let composer: HearthComposer | null = null;
    let dictation: Dictation | null = null;
    const pointer = window.matchMedia("(pointer: coarse)");
    const syncSubmitKey = () => {
      if (composer) composer.submitOnEnter = !pointer.matches;
    };
    pointer.addEventListener("change", syncSubmitKey);

    void (async () => {
      // The component extends HTMLElement at module scope, so it must only be
      // imported in the browser; `onMount` does not run during SSR.
      const { defineHearthComposer } = await import("./composer/index.js");
      if (disposed) return;
      defineHearthComposer();

      const element = document.createElement("hearth-composer") as HearthComposer;
      composer = element;
      syncSubmitKey();
      applyTheme(element);
      element.mode = props.mode ?? "channel";
      element.toggleAttribute("compact", Boolean(props.compact));
      element.placeholder = props.placeholder ?? "";
      element.upload = async (file, { onProgress, signal }) => {
        const spaceId = props.spaceId; // solid-reactivity-ok: handler, re-reads per call
        if (!spaceId) throw new Error("This chat is not part of a space.");
        const referenceId = props.referenceId; // solid-reactivity-ok: handler, re-reads per call

        const result = await uploadFile(file, {
          spaceId,
          referenceId,
          label: file.name,
          progressToast: false,
          errorToast: false,
          signal,
          onProgress: (progress) => onProgress(Math.round(progress * 100)),
        });
        if (!result.url) throw new Error("The upload did not return a URL.");
        uploaded.set(result.url, result);
        if (referenceId) {
          queryClient.invalidateQueries({
            queryKey: referenceUploadsQueryKey(spaceId, referenceId),
          });
        }
        return { url: result.url };
      };
      element.addEventListener("composer-send", (event) => {
        const detail = (event as CustomEvent<ComposerSendDetail>).detail;
        const attachments = detail.attachments
          .map(toChatAttachment)
          .filter(
            (attachment): attachment is ChatAttachment & { url: string } =>
              attachment !== null,
          );
        props.onSubmit({
          markdown: stripFileReferences(detail.markdown),
          attachments,
        });
      });
      element.addEventListener("composer-stop", () => props.onStop?.());

      dictation = new Dictation({
        onState: (state) => {
          element.dictationState = state;
        },
        onTranscript: (text) => element.insertText(text),
        onError: (message) => useToast().error(message),
        onEmpty: () => useToast().show("Nothing was recognised", "info"),
      });
      element.addEventListener("composer-dictate", () => void dictation?.toggle());

      host?.append(element);
      setElement(element);
      props.ref?.(handle);
    })();

    onCleanup(() => {
      disposed = true;
      dictation?.cancel();
      pointer.removeEventListener("change", syncSubmitKey);
    });
  });

  createEffect(() => {
    const composer = element();
    if (!composer) return;
    composer.placeholder = props.placeholder ?? "";
    composer.mode = props.mode ?? "channel";
    composer.toggleAttribute("compact", Boolean(props.compact));
    composer.toggleAttribute("expanded", Boolean(props.expanded));
    composer.submitKey = props.submitKey ?? "enter";
    composer.allowAttachments = props.allowAttachments ?? true;
    composer.allowDictation =
      Boolean(props.dictation) &&
      (Boolean(config().TRANSCRIBE_ENABLED) || webSpeechAvailable());
  });

  createEffect(() => {
    const composer = element();
    if (!composer) return;
    composer.readonly = Boolean(props.readonly);
    composer.readonlyText = props.readonlyText ?? "";
  });

  createEffect(() => {
    const composer = element();
    if (!composer) return;
    composer.generating = Boolean(props.generating);
  });

  createEffect(() => {
    const composer = element();
    if (!composer) return;
    composer.persistKey = props.persistKey ?? "";
  });

  createEffect(() => {
    const composer = element();
    const spaceId = props.spaceId; // solid-reactivity-ok: tracked read, inside the effect
    if (!composer || !spaceId) return;
    void loadMentionSources(spaceId)
      .then((sources) => {
        if (element() === composer && props.spaceId === spaceId) {
          const excluded = props.excludeDocumentId; // solid-reactivity-ok: read when the sources arrive
          composer.mentionSources = excluded
            ? {
                ...sources,
                documents: sources.documents?.filter(
                  (document) => document.id !== excluded,
                ),
              }
            : sources;
        }
      })
      .catch(() => undefined);
  });

  return <div ref={host} class="w-full" />;
}
