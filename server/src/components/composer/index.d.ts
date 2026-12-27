export interface MentionPerson {
  id: string;
  name: string;
  handle?: string;
  role?: string;
  meta?: string;
  color?: string;
  initials?: string;
  kind?: string;
}

export interface MentionDocument {
  id: string;
  title: string;
  type?: string;
  meta?: string;
  color?: string;
}

export interface MentionSources {
  people?: MentionPerson[];
  documents?: MentionDocument[];
}

export type AttachmentStatus = "uploading" | "complete" | "error";

export interface AttachmentInput {
  id?: string;
  name: string;
  size: number;
  type?: string;
  url?: string | null;
  preview?: string | null;
}

export interface ComposerAttachment {
  id: string;
  name: string;
  size: number;
  type: string;
  status: AttachmentStatus;
  progress: number;
  url: string | null;
  preview: string | null;
  error: string | null;
  retryable: boolean;
}

export interface ComposerStatus {
  kind?: "thinking" | "tool" | "writing" | "uploading" | "custom" | string;
  text: string;
  startedAt?: number;
  progress?: number;
}

export interface ComposerDraftInput {
  markdown?: string;
  html?: string | null;
  attachments?: AttachmentInput[];
}

export interface ComposerDraft {
  markdown: string;
  html: string;
  attachments: AttachmentInput[];
}

export interface UploadResult {
  url: string;
}

export type UploadHandler = (
  file: File,
  options: {
    onProgress: (value: number) => void;
    signal: AbortSignal;
  },
) => Promise<string | UploadResult> | string | UploadResult;

export interface ComposerSendDetail {
  markdown: string;
  html: string;
  attachments: AttachmentInput[];
  queued?: boolean;
}

export interface ComposerQueueDetail extends ComposerSendDetail {
  queueLength: number;
}

export interface ComposerQueueItem {
  id: string;
  preview: string;
  attachmentCount: number;
}

export interface ComposerQueueChangeDetail {
  queue: ComposerQueueItem[];
}

export interface ComposerDraftChangeDetail {
  key: string;
  hasDraft: boolean;
}

export interface ComposerAttachmentErrorDetail {
  name: string;
  message: string;
}

export interface QueuedMessage extends ComposerSendDetail {
  id: string;
  queuedAt: number;
}

export interface HearthComposerEventMap {
  "composer-send": CustomEvent<ComposerSendDetail>;
  "composer-stop": CustomEvent<Record<string, never>>;
  "composer-queue": CustomEvent<ComposerQueueDetail>;
  "composer-queue-change": CustomEvent<ComposerQueueChangeDetail>;
  "composer-draft-change": CustomEvent<ComposerDraftChangeDetail>;
  "composer-attachment-error": CustomEvent<ComposerAttachmentErrorDetail>;
  "composer-dictate": CustomEvent<Record<string, never>>;
}

export class HearthComposer extends HTMLElement {
  static readonly observedAttributes: readonly string[];

  constructor();

  mode: "channel" | "bot" | string;
  readonly: boolean;
  generating: boolean;
  submitOnEnter: boolean;
  submitKey: "enter" | "mod+enter";
  allowAttachments: boolean;
  allowDictation: boolean;
  dictationState: "idle" | "starting" | "recording" | "transcribing";
  persistKey: string;
  placeholder: string;
  readonlyText: string;
  accept: string;
  maxFileSize: number;

  mentionSources: MentionSources;
  upload: UploadHandler | null;
  status: ComposerStatus | string | null;

  readonly markdown: string;
  readonly html: string;
  value: string;
  readonly draft: ComposerDraft;
  readonly attachmentList: ComposerAttachment[];
  readonly queuedMessages: QueuedMessage[];
  readonly isUploading: boolean;
  readonly canSend: boolean;

  focus(): void;
  refresh(): void;
  clear(): void;
  clearQueue(): void;
  flushQueue(): void;
  send(): boolean;
  stop(): boolean;

  addFiles(files: FileList | File[], options?: { range?: Range | null }): void;
  insertText(text: string): void;
  restoreDraft(draft: ComposerDraftInput, options?: { focus?: boolean }): void;
  setContent(content: ComposerDraftInput, options?: { focus?: boolean }): void;

  addEventListener<K extends keyof HearthComposerEventMap>(
    type: K,
    listener: (this: HearthComposer, event: HearthComposerEventMap[K]) => void,
    options?: boolean | AddEventListenerOptions,
  ): void;
  addEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions,
  ): void;
  removeEventListener<K extends keyof HearthComposerEventMap>(
    type: K,
    listener: (this: HearthComposer, event: HearthComposerEventMap[K]) => void,
    options?: boolean | EventListenerOptions,
  ): void;
  removeEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | EventListenerOptions,
  ): void;
}

export function defineHearthComposer(tagName?: string): void;

export interface MarkdownRenderOptions {
  docRefs?: "chip" | "link";
  files?: Record<string, AttachmentInput> | null;
  headingBase?: number;
  editor?: boolean;
}

export function renderMarkdown(
  markdown?: string,
  options?: MarkdownRenderOptions,
): string;
export function toMarkdown(root: Node): string;
export function markdownPreview(markdown?: string): string;

export class MentionMenu {
  constructor(options: {
    element: HTMLElement;
    wrap: HTMLElement;
    onPick: (item: unknown) => void;
  });
  readonly isOpen: boolean;
  sources: MentionSources;
  open(query: string, anchorRect: DOMRect, mode: string): void;
  close(): void;
}

export function createMentionPill(item: {
  kind: "person" | "doc";
  id: string;
  label: string;
  color?: string;
  initials?: string;
}): HTMLElement;

export const composerStyles: string;

declare global {
  interface HTMLElementTagNameMap {
    "hearth-composer": HearthComposer;
  }
}
