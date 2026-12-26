import { createFilePill, createFilePillPlaceholder, updateFilePill } from "./files.js";
import { icon } from "./icons.js";
import { markdownPreview, renderMarkdown, toMarkdown } from "./markdown.js";
import { createMentionPill, MentionMenu } from "./mentions.js";
import { styles } from "./styles.js";
import {
  clamp,
  debounce,
  escapeHtml,
  formatBytes,
  formatElapsed,
  initialsOf,
  safeColor,
  splitFileName,
  uid,
} from "./util.js";

const DEFAULT_MAX_FILE_SIZE = 10 * 1024 * 1024;
const DRAFT_PREFIX = "hearth-composer:draft:";

const ALLOWED_TAGS = new Set([
  "B",
  "STRONG",
  "I",
  "EM",
  "U",
  "S",
  "CODE",
  "A",
  "BR",
  "DIV",
  "P",
  "H1",
  "H2",
  "H3",
  "UL",
  "OL",
  "LI",
  "SPAN",
  "BLOCKQUOTE",
]);

function sanitizeEditorHtml(html) {
  const template = document.createElement("template");
  template.innerHTML = html;

  const walk = (parent) => {
    for (const node of [...parent.childNodes]) {
      if (node.nodeType === 3) continue;
      if (node.nodeType !== 1) {
        node.remove();
        continue;
      }

      if (node.tagName === "SPAN" && node.dataset?.mentionId) {
        node.replaceWith(
          createMentionPill({
            kind: node.dataset.kind === "doc" ? "doc" : "person",
            id: node.dataset.mentionId,
            label: node.dataset.label ?? "",
            color: safeColor(node.dataset.color),
            initials: node.dataset.initials,
          }),
        );
        continue;
      }

      if (node.tagName === "SPAN" && node.dataset?.fileId) {
        node.replaceWith(
          createFilePillPlaceholder(node.dataset.fileId, node.dataset.label ?? ""),
        );
        continue;
      }

      if (!ALLOWED_TAGS.has(node.tagName)) {
        if (
          [
            "SCRIPT",
            "STYLE",
            "IFRAME",
            "OBJECT",
            "EMBED",
            "IMG",
            "SVG",
            "LINK",
            "META",
          ].includes(node.tagName)
        ) {
          node.remove();
          continue;
        }
        const container = document.createElement("span");
        while (node.firstChild) container.append(node.firstChild);
        walk(container);
        node.replaceWith(...container.childNodes);
        continue;
      }

      const href = node.tagName === "A" ? node.getAttribute("href") : null;
      for (const attribute of [...node.attributes]) node.removeAttribute(attribute.name);

      if (node.tagName === "A") {
        if (!/^(https?:|mailto:)/i.test(href ?? "")) {
          const container = document.createElement("span");
          while (node.firstChild) container.append(node.firstChild);
          walk(container);
          node.replaceWith(...container.childNodes);
          continue;
        }
        node.setAttribute("href", href);
        node.setAttribute("target", "_blank");
        node.setAttribute("rel", "noreferrer");
      }

      walk(node);
    }
  };

  walk(template.content);
  return template.innerHTML;
}

function attachmentChipHtml(attachment) {
  const isImage = attachment.type?.startsWith("image/");
  const thumb =
    isImage && attachment.preview
      ? `<img src="${escapeHtml(attachment.preview)}" alt="" />`
      : icon(isImage ? "image" : "file");

  const percent = Math.round(attachment.progress ?? 0);
  const isUploading = attachment.status === "uploading";
  const isError = attachment.status === "error";
  const meta = isUploading
    ? `${formatBytes(attachment.size)} · Uploading ${percent}%`
    : isError
      ? `${formatBytes(attachment.size)} · Upload failed`
      : formatBytes(attachment.size);
  const retry =
    isError && attachment.retryable
      ? '<button class="att-retry" type="button" data-att-action="retry">Retry</button>'
      : "";
  const progressStyle = isUploading
    ? ` style="--att-progress:${clamp(percent, 0, 100)}%"`
    : "";
  const metaTitle = isError
    ? ` title="${escapeHtml(attachment.error ?? "Upload failed.")}"`
    : "";
  const { head, tail } = splitFileName(attachment.name);

  return `
    <div class="attachment" data-att-id="${escapeHtml(attachment.id)}" data-status="${attachment.status}"${progressStyle}>
      <div class="att-main">
        <div class="att-thumb" data-kind="${isImage ? "image" : "file"}">${thumb}</div>
        <div class="att-copy">
          <div class="att-name" title="${escapeHtml(attachment.name)}"><span class="file-name-head">${escapeHtml(head)}</span><span class="file-name-tail">${escapeHtml(tail)}</span></div>
          <div class="att-meta"${metaTitle}>
            ${isError ? icon("alert", "att-meta-icon") : ""}
            <span class="att-meta-text">${escapeHtml(meta)}</span>
            ${retry}
          </div>
        </div>
        <button class="att-remove" type="button" data-att-action="remove" aria-label="Remove ${escapeHtml(attachment.name)}">${icon("x")}</button>
      </div>
    </div>`;
}

function queuePreview(payload) {
  return payload.preview || markdownPreview(payload.markdown) || "Untitled message";
}

/**
 * @element hearth-composer
 *
 * A rich, chat-ready message composer.
 *
 * Attributes: placeholder, mode ("channel" | "bot"), readonly, readonly-text,
 * generating, persist-key, max-file-size, accept, submit-on-enter,
 * submit-key ("enter" | "mod+enter"), allow-attachments.
 *
 * Properties: mentionSources, upload, status, generating, readonly, persistKey, submitOnEnter.
 *
 * Events: composer-send, composer-stop, composer-queue, composer-queue-change,
 * composer-draft-change, composer-attachment-error.
 */
export class HearthComposer extends HTMLElement {
  static observedAttributes = [
    "placeholder",
    "mode",
    "readonly",
    "readonly-text",
    "generating",
    "persist-key",
    "max-file-size",
    "accept",
    "submit-on-enter",
    "submit-key",
    "allow-attachments",
    "allow-dictation",
  ];

  constructor() {
    super();

    this.shadow = this.attachShadow({ mode: "open", delegatesFocus: true });
    const style = document.createElement("style");
    style.textContent = styles;
    this.shadow.append(style);

    const wrap = document.createElement("div");
    wrap.className = "wrap";
    wrap.setAttribute("part", "wrap");
    wrap.innerHTML = `
      <div class="queue" part="queue" hidden>
        <div class="queue-head">
          <span class="queue-glyph">${icon("clock")}</span>
          <span class="queue-title"></span>
          <span class="queue-sub">sends when this turn ends</span>
          <button class="queue-clear" type="button">Clear</button>
        </div>
        <div class="queue-list"></div>
      </div>

      <div class="attachments" part="attachments" hidden></div>

      <div class="composer" part="composer">
        <div class="editor-wrap">
          <div class="editor" contenteditable="true" role="textbox" aria-multiline="true" spellcheck="true"></div>
          <div class="placeholder" aria-hidden="true"></div>
        </div>

        <div class="footer" part="footer">
          <button class="attach" type="button" data-action="attach" aria-label="Attach files" title="Attach files">${icon("paperclip")}</button>
          <button class="dictate" type="button" data-action="dictate" aria-label="Dictate" title="Dictate" hidden>${icon("mic")}</button>
          <div class="status" part="status" aria-live="polite" hidden>
            <span class="status-icon"></span>
            <span class="status-text"></span>
            <span class="status-time"></span>
            <span class="status-queued" hidden></span>
          </div>
          <div class="footer-right">
            <button class="stop" type="button" aria-label="Stop generating" title="Stop generating (Esc)" hidden>${icon("stop")}</button>
            <button class="send" type="button" aria-label="Send message" title="Send message (Enter)" disabled>${icon("enter")}</button>
          </div>
        </div>

        <div class="drop-veil" hidden>${icon("upload")}<span>Drop files to attach</span></div>

        <input class="file-input" type="file" multiple hidden />
      </div>

      <div class="readonly" part="readonly" hidden>
        <div class="readonly-icon">${icon("lock")}</div>
        <div class="readonly-copy">
          <div class="readonly-title">Read-only channel</div>
          <div class="readonly-text">Only workspace admins can post here.</div>
        </div>
      </div>

      <div class="mention-menu" part="mention-menu" role="listbox" hidden></div>
    `;
    this.shadow.append(wrap);
    this.wrap = wrap;

    this.refs = {
      composer: wrap.querySelector(".composer"),
      editor: wrap.querySelector(".editor"),
      placeholder: wrap.querySelector(".placeholder"),
      send: wrap.querySelector(".send"),
      stop: wrap.querySelector(".stop"),
      attach: wrap.querySelector('[data-action="attach"]'),
      dictate: wrap.querySelector('[data-action="dictate"]'),
      file: wrap.querySelector(".file-input"),
      attachments: wrap.querySelector(".attachments"),
      dropVeil: wrap.querySelector(".drop-veil"),
      queue: wrap.querySelector(".queue"),
      queueTitle: wrap.querySelector(".queue-title"),
      queueList: wrap.querySelector(".queue-list"),
      queueClear: wrap.querySelector(".queue-clear"),
      status: wrap.querySelector(".status"),
      statusIcon: wrap.querySelector(".status-icon"),
      statusText: wrap.querySelector(".status-text"),
      statusTime: wrap.querySelector(".status-time"),
      statusQueued: wrap.querySelector(".status-queued"),
      readonly: wrap.querySelector(".readonly"),
      readonlyText: wrap.querySelector(".readonly-text"),
    };

    this.editor = this.refs.editor;
    this.attachments = [];
    this.queue = [];
    this.sources = { people: [], documents: [] };
    this.uploader = null;
    this.statusValue = null;
    this.persistKeyValue = "";
    this.loadedKey = null;
    this.generatingSince = 0;
    this.dragDepth = 0;
    this.hydrating = false;
    this.lastRange = null;
    this.lastDraftState = null;
    this.lastTraySignature = null;
    this.lastStatusMarkup = "";
    this.sendIconName = null;
    this.dictationStateValue = "idle";
    this.dictationStartedAt = 0;
    this.flushTimer = null;
    this.tickTimer = null;
    this.createdUrls = new Set();

    this.saveTimer = debounce(() => this.persistDraft(), 350);

    this.mentionMenu = new MentionMenu({
      element: wrap.querySelector(".mention-menu"),
      wrap,
      onPick: (item) => this.insertMention(item),
    });
    this.mentionMenu.sources = this.sources;

    this.wire();
  }

  connectedCallback() {
    this.editor.setAttribute("role", "textbox");
    this.editor.setAttribute("aria-multiline", "true");
    this.refs.file.accept = this.getAttribute("accept") ?? "";
    this.syncSubmitKey();
    this.syncAttachments();

    this.updatePlaceholder();
    this.syncReadonly();
    this.syncGenerating();
    this.syncDictation();
    this.updateSendState();
    this.renderStatus();

    if (this.loadedKey !== this.persistKeyValue) this.loadPersistedDraft();
    this.resumeUploads();

    if (!this.documentListenersAttached) {
      document.addEventListener("pointerdown", this.handleOutsidePointer, true);
      this.documentListenersAttached = true;
    }

    if (!this.resizeObserver) {
      this.resizeObserver = new ResizeObserver(() => this.resize());
      this.resizeObserver.observe(this);
    }

    if (!this.tickTimer) {
      this.tickTimer = setInterval(() => {
        const status = this.displayStatus();
        if (["thinking", "tool", "writing", "dictation"].includes(status?.kind)) {
          this.renderStatus();
        }
      }, 1000);
    }

    this.resize();
  }

  disconnectedCallback() {
    this.saveTimer.flush();
    this.cancelFlush();
    clearInterval(this.tickTimer);
    this.tickTimer = null;
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;

    if (this.documentListenersAttached) {
      document.removeEventListener("pointerdown", this.handleOutsidePointer, true);
      this.documentListenersAttached = false;
    }

    this.mentionMenu.close();
    this.abortUploads();
  }

  attributeChangedCallback(name, oldValue, newValue) {
    if (oldValue === newValue) return;

    if (name === "placeholder") {
      this.updatePlaceholder();
    } else if (name === "readonly") {
      this.syncReadonly();
    } else if (name === "readonly-text") {
      this.updateReadonlyText();
    } else if (name === "generating") {
      this.syncGenerating();
    } else if (name === "persist-key") {
      this.applyPersistKey(newValue ?? "");
    } else if (name === "accept") {
      this.refs.file.accept = newValue ?? "";
    } else if (name === "submit-on-enter") {
      this.syncSubmitKey();
    } else if (name === "submit-key") {
      this.syncSubmitKey();
    } else if (name === "allow-attachments") {
      this.syncAttachments();
    } else if (name === "allow-dictation") {
      this.syncDictation();
    } else if (name === "mode") {
      this.maybeMentions();
    }
  }

  /* ------------------------------------------------------------- public API */

  get generating() {
    return this.hasAttribute("generating");
  }

  set generating(value) {
    this.toggleAttribute("generating", Boolean(value));
  }

  get readonly() {
    return this.hasAttribute("readonly");
  }

  set readonly(value) {
    this.toggleAttribute("readonly", Boolean(value));
  }

  get persistKey() {
    return this.persistKeyValue;
  }

  set persistKey(value) {
    if (value) this.setAttribute("persist-key", value);
    else this.removeAttribute("persist-key");
  }

  get placeholder() {
    return this.getAttribute("placeholder") ?? "Message";
  }

  set placeholder(value) {
    this.setAttribute("placeholder", value ?? "");
  }

  get readonlyText() {
    return this.getAttribute("readonly-text") ?? "Only workspace admins can post here.";
  }

  set readonlyText(value) {
    this.setAttribute("readonly-text", value ?? "");
  }

  get submitOnEnter() {
    const value = this.getAttribute("submit-on-enter");
    return value === null || !["false", "0", "off"].includes(value.toLowerCase());
  }

  set submitOnEnter(value) {
    if (value) this.removeAttribute("submit-on-enter");
    else this.setAttribute("submit-on-enter", "false");
  }

  syncSubmitKey() {
    const sendsOnEnter = this.submitKey === "enter" && this.submitOnEnter;
    this.editor?.setAttribute("enterkeyhint", sendsOnEnter ? "send" : "enter");
  }

  get submitKey() {
    return this.getAttribute("submit-key") === "mod+enter" ? "mod+enter" : "enter";
  }

  set submitKey(value) {
    if (value === "mod+enter") this.setAttribute("submit-key", "mod+enter");
    else this.removeAttribute("submit-key");
  }

  get allowAttachments() {
    const value = this.getAttribute("allow-attachments");
    return value === null || !["false", "0", "off"].includes(value.toLowerCase());
  }

  set allowAttachments(value) {
    if (value) this.removeAttribute("allow-attachments");
    else this.setAttribute("allow-attachments", "false");
  }

  syncAttachments() {
    this.refs.attach.hidden = !this.allowAttachments;
    if (!this.allowAttachments) {
      this.refs.attachments.hidden = true;
      this.refs.attachments.innerHTML = "";
      this.refs.dropVeil.hidden = true;
      this.refs.file.value = "";
    }
  }

  get allowDictation() {
    const value = this.getAttribute("allow-dictation");
    return value !== null && !["false", "0", "off"].includes(value.toLowerCase());
  }

  set allowDictation(value) {
    if (value) this.setAttribute("allow-dictation", "true");
    else this.removeAttribute("allow-dictation");
  }

  syncDictation() {
    this.refs.dictate.hidden = !this.allowDictation;
    this.updateDictationUI();
  }

  get dictationState() {
    return this.dictationStateValue;
  }

  set dictationState(value) {
    const next = ["starting", "recording", "transcribing"].includes(value)
      ? value
      : "idle";
    if (next === this.dictationStateValue) return;
    this.dictationStateValue = next;
    if (next === "starting" || next === "recording") {
      this.dictationStartedAt ||= Date.now();
    } else {
      this.dictationStartedAt = 0;
    }
    this.updateDictationUI();
    this.renderStatus();
  }

  updateDictationUI() {
    const recording = this.dictationStateValue === "recording";
    const transcribing = this.dictationStateValue === "transcribing";
    this.refs.dictate.classList.toggle(
      "is-recording",
      recording || this.dictationStateValue === "starting",
    );
    this.refs.dictate.classList.toggle("is-transcribing", transcribing);
    const label = recording ? "Stop dictation" : "Dictate";
    this.refs.dictate.setAttribute("aria-label", label);
    this.refs.dictate.title = label;
  }

  get accept() {
    return this.getAttribute("accept") ?? "";
  }

  set accept(value) {
    this.setAttribute("accept", value ?? "");
  }

  get maxFileSize() {
    const parsed = Number(this.getAttribute("max-file-size"));
    return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_MAX_FILE_SIZE;
  }

  set maxFileSize(value) {
    this.setAttribute("max-file-size", String(value));
  }

  get mode() {
    return this.getAttribute("mode") ?? "channel";
  }

  set mode(value) {
    this.setAttribute("mode", value);
  }

  get mentionSources() {
    return this.sources;
  }

  set mentionSources(value) {
    this.sources = {
      people: value?.people ?? [],
      documents: value?.documents ?? [],
    };
    this.mentionMenu.sources = this.sources;
  }

  get upload() {
    return this.uploader;
  }

  set upload(value) {
    this.uploader = typeof value === "function" ? value : null;
  }

  get status() {
    return this.statusValue;
  }

  set status(value) {
    if (value == null || value === "") {
      this.statusValue = null;
    } else if (typeof value === "string") {
      this.statusValue = { kind: "custom", text: value };
    } else {
      this.statusValue = { ...value, text: String(value.text ?? "") };
    }
    this.renderStatus();
  }

  get markdown() {
    return toMarkdown(this.editor);
  }

  get html() {
    return this.editor.innerHTML;
  }

  get value() {
    return this.markdown;
  }

  set value(value) {
    this.setContent({
      markdown: String(value ?? ""),
      attachments: this.serializableAttachments(),
    });
  }

  get draft() {
    return {
      html: this.editor.innerHTML,
      markdown: this.markdown,
      attachments: this.serializableAttachments(),
    };
  }

  get attachmentList() {
    return this.attachments.map((attachment) => ({
      id: attachment.id,
      name: attachment.name,
      size: attachment.size,
      type: attachment.type,
      status: attachment.status,
      progress: attachment.progress,
      url: attachment.url,
      preview: attachment.preview,
      error: attachment.error,
      retryable: attachment.retryable,
    }));
  }

  get queuedMessages() {
    return this.queue.map((item) => ({
      id: item.id,
      markdown: item.markdown,
      html: item.html,
      attachments: item.attachments.map((attachment) => ({ ...attachment })),
      queuedAt: item.queuedAt,
    }));
  }

  get isUploading() {
    return this.attachments.some((attachment) => attachment.status === "uploading");
  }

  get canSend() {
    if (this.readonly) return false;
    if (this.attachments.some((attachment) => attachment.status !== "complete"))
      return false;
    const hasText = this.editor.textContent.replaceAll("\u200b", "").trim().length > 0;
    return (
      hasText || this.attachments.some((attachment) => attachment.status === "complete")
    );
  }

  selection() {
    const root = this.editor.getRootNode();
    return root.getSelection?.() ?? document.getSelection();
  }

  focus() {
    this.editor.focus({ preventScroll: true });
    const range = document.createRange();
    range.selectNodeContents(this.editor);
    range.collapse(false);
    const selection = this.selection();
    selection?.removeAllRanges();
    selection?.addRange(range);
  }

  refresh() {
    this.resize();
    this.renderStatus();
  }

  clear() {
    this.clearContent();
    this.focus();
  }

  insertText(text) {
    const value = String(text ?? "");
    if (this.readonly || !value) return;

    const range = this.attachmentRange();
    this.editor.focus({ preventScroll: true });
    if (range) {
      const selection = this.selection();
      selection?.removeAllRanges();
      selection?.addRange(range);
    } else {
      this.focus();
    }

    document.execCommand("insertText", false, value);
    this.handleInput();
    this.rememberCaret();
    this.maybeMentions();
  }

  clearQueue() {
    this.cancelFlush();
    this.queue = [];
    this.renderQueue();
    this.emitQueueChange();
    this.renderStatus();
  }

  flushQueue() {
    this.cancelFlush();
    this.flushNext();
  }

  send() {
    if (!this.canSend) return false;
    this.requestSend();
    return true;
  }

  stop() {
    if (!this.generating) return false;
    this.requestStop();
    return true;
  }

  addFiles(fileList, { range = null } = {}) {
    if (this.readonly || !this.allowAttachments) return;
    const files = [...fileList].filter((file) => file instanceof File);
    if (!files.length) return;

    const added = [];
    for (const file of files) {
      const attachment = {
        id: uid("att"),
        file,
        name: file.name || "Pasted image",
        size: file.size,
        type: file.type,
        status: "uploading",
        progress: 0,
        url: null,
        preview: null,
        error: null,
        retryable: true,
        controller: null,
      };

      if (file.size > this.maxFileSize) {
        attachment.status = "error";
        attachment.error = `File is larger than ${formatBytes(this.maxFileSize)}.`;
        attachment.retryable = false;
      } else if (file.type.startsWith("image/") && file.size <= 1_500_000) {
        this.readPreview(attachment);
      }

      this.attachments.push(attachment);
      added.push(attachment);
    }

    this.insertFilePills(added, range);
    this.renderAttachments();
    this.syncUI();
    this.resumeUploads();

    this.saveTimer();
  }

  rememberCaret() {
    const range = this.caretRange();
    if (range) this.lastRange = range.cloneRange();
  }

  attachmentRange() {
    const current = this.caretRange();
    if (current) return current.cloneRange();
    if (this.lastRange && this.editor.contains(this.lastRange.startContainer)) {
      return this.lastRange.cloneRange();
    }
    return null;
  }

  caretRangeAtPoint(x, y) {
    const position = document.caretPositionFromPoint?.(x, y, {
      shadowRoots: [this.shadow],
    });
    if (
      position?.offsetNode &&
      (position.offsetNode === this.editor || this.editor.contains(position.offsetNode))
    ) {
      const element =
        position.offsetNode.nodeType === Node.ELEMENT_NODE
          ? position.offsetNode
          : position.offsetNode.parentElement;
      const pill = element?.closest?.(".file-pill, .mention-pill");
      const range = document.createRange();
      if (pill) {
        range.setStartAfter(pill);
      } else {
        range.setStart(position.offsetNode, position.offset);
      }
      range.collapse(true);
      return range;
    }

    const range = document.caretRangeFromPoint?.(x, y);
    if (
      range &&
      (range.startContainer === this.editor || this.editor.contains(range.startContainer))
    ) {
      return range;
    }
    return null;
  }

  insertFilePills(attachments, range = null) {
    if (!attachments.length) return;
    let insertion = range?.cloneRange() ?? this.attachmentRange();
    if (
      !insertion ||
      (insertion.startContainer !== this.editor &&
        !this.editor.contains(insertion.startContainer))
    ) {
      insertion = document.createRange();
      insertion.selectNodeContents(this.editor);
    }
    insertion.collapse(false);

    let needsLead = false;
    try {
      const before = document.createRange();
      before.selectNodeContents(this.editor);
      before.setEnd(insertion.startContainer, insertion.startOffset);
      needsLead = /\S$/.test(before.toString());
    } catch {
      needsLead = /\S$/.test(this.editor.textContent);
    }

    const fragment = document.createDocumentFragment();
    if (needsLead) fragment.append(document.createTextNode(" "));
    let lastSpace = null;
    for (const attachment of attachments) {
      fragment.append(createFilePill(attachment));
      lastSpace = document.createTextNode(" ");
      fragment.append(lastSpace);
    }
    insertion.insertNode(fragment);

    this.editor.focus({ preventScroll: true });
    if (lastSpace) {
      const caret = document.createRange();
      caret.setStart(lastSpace, 1);
      caret.collapse(true);
      const selection = this.selection();
      selection?.removeAllRanges();
      selection?.addRange(caret);
      this.normalizeSpaces();
      this.lastRange = this.caretRange() ?? caret.cloneRange();
    }
  }

  updateAttachmentPills(attachment) {
    for (const pill of this.editor.querySelectorAll("[data-file-id]")) {
      if (pill.dataset.fileId === attachment.id) updateFilePill(pill, attachment);
    }
  }

  referencedFileIds() {
    return new Set(
      [...this.editor.querySelectorAll("[data-file-id]")].map(
        (pill) => pill.dataset.fileId,
      ),
    );
  }

  attachmentTraySignature() {
    if (this.readonly) return "";
    const referenced = this.referencedFileIds();
    return this.attachments
      .filter(
        (attachment) =>
          attachment.status !== "complete" || !referenced.has(attachment.id),
      )
      .map((attachment) => `${attachment.id}:${attachment.status}`)
      .join("|");
  }

  syncAttachmentTray() {
    if (this.attachmentTraySignature() === this.lastTraySignature) return;
    this.renderAttachments();
  }

  hydrateFilePills() {
    const ids = new Set(this.attachments.map((attachment) => attachment.id));
    for (const pill of [...this.editor.querySelectorAll("[data-file-id]")]) {
      if (!ids.has(pill.dataset.fileId)) {
        pill.remove();
        continue;
      }
      const attachment = this.attachments.find(
        (entry) => entry.id === pill.dataset.fileId,
      );
      updateFilePill(pill, attachment);
    }
    this.normalizeSpaces();
  }

  removeFilePills(id) {
    for (const pill of [...this.editor.querySelectorAll("[data-file-id]")]) {
      if (pill.dataset.fileId === id) pill.remove();
    }
  }

  restoreDraft(draft, { focus = true } = {}) {
    const html =
      draft?.html ??
      renderMarkdown(draft?.markdown ?? "", { headingBase: 0, editor: true });
    this.abortUploads();
    this.mentionMenu.close();
    this.editor.innerHTML = sanitizeEditorHtml(html);
    this.attachments = (draft?.attachments ?? []).map((attachment) => ({
      id: attachment.id ?? uid("att"),
      file: null,
      name: attachment.name ?? "Attachment",
      size: attachment.size ?? 0,
      type: attachment.type ?? "",
      status: "complete",
      progress: 100,
      url: attachment.url ?? attachment.preview ?? null,
      preview: attachment.preview ?? null,
      error: null,
      retryable: false,
      controller: null,
    }));

    this.hydrateFilePills();
    this.renderAttachments();
    this.syncUI();
    this.saveTimer.cancel();
    this.persistDraft();
    if (focus) this.focus();
    else this.resize();
  }

  setContent(
    { markdown = "", html = null, attachments = [] } = {},
    { focus = false } = {},
  ) {
    this.restoreDraft({ markdown, html, attachments }, { focus });
  }

  /* --------------------------------------------------------------- rendering */

  updatePlaceholder() {
    const text = this.getAttribute("placeholder") ?? "Message";
    this.refs.placeholder.textContent = text;
    this.editor.setAttribute("aria-label", text);
  }

  syncReadonly() {
    const readonly = this.readonly;
    this.refs.composer.hidden = readonly;
    this.refs.readonly.hidden = !readonly;
    this.refs.queue.hidden = readonly || !this.queue.length;
    if (readonly) this.mentionMenu.close();
    this.updateReadonlyText();
    this.renderAttachments();
    this.renderStatus();
    if (!readonly) {
      this.syncUI();
      this.scheduleFlush();
    }
  }

  updateReadonlyText() {
    this.refs.readonlyText.textContent =
      this.getAttribute("readonly-text") ?? "Only workspace admins can post here.";
  }

  syncGenerating() {
    if (this.generating) {
      this.generatingSince ||= Date.now();
      this.cancelFlush();
    } else {
      this.generatingSince = 0;
      this.scheduleFlush();
    }

    this.refs.stop.hidden = !this.generating;
    this.updateSendState();
    this.renderStatus();
  }

  syncUI() {
    const hasText = this.editor.textContent.replaceAll("\u200b", "").trim().length > 0;
    this.refs.placeholder.hidden = hasText;
    this.syncIdleState(hasText);
    this.updateSendState();
    this.resize();
  }

  /** Empty and unfocused: the host app may collapse it into a bar (`data-idle`). */
  syncIdleState(hasText) {
    const empty = !hasText && this.attachments.length === 0 && !this.generating;
    this.refs.composer.classList.toggle("is-empty", empty);
    this.toggleAttribute("data-idle", empty && !this.editor.matches(":focus"));
  }

  updateSendState() {
    const canSend = this.canSend;
    this.refs.send.disabled = !canSend;
    this.refs.send.classList.toggle("can-queue", this.generating && canSend);
    this.refs.send.title = this.generating
      ? "Queue message (Enter)"
      : "Send message (Enter)";
    this.refs.send.setAttribute(
      "aria-label",
      this.generating ? "Queue message" : "Send message",
    );
    const iconName = this.generating ? "clock" : "enter";
    if (this.sendIconName !== iconName) {
      this.refs.send.innerHTML = icon(iconName);
      this.sendIconName = iconName;
    }
  }

  resize() {
    if (!this.isConnected || this.getClientRects().length === 0) return;
    const editor = this.editor;
    const max = parseFloat(getComputedStyle(editor).maxHeight) || 224;
    editor.style.height = "auto";
    const next = Math.min(editor.scrollHeight, max);
    editor.style.height = `${next}px`;
    editor.style.overflowY = editor.scrollHeight > max ? "auto" : "hidden";
  }

  /* --------------------------------------------------------------- composing */

  wire() {
    this.refs.attach.addEventListener("mousedown", (event) => {
      event.preventDefault();
      this.rememberCaret();
    });
    this.refs.attach.addEventListener("click", () => {
      if (this.allowAttachments) this.refs.file.click();
    });

    this.refs.dictate.addEventListener("mousedown", (event) => {
      event.preventDefault();
      this.rememberCaret();
    });
    this.refs.dictate.addEventListener("click", () => {
      if (this.allowDictation && !this.readonly) this.emit("composer-dictate", {});
    });

    this.refs.composer.addEventListener("mousedown", (event) => {
      if (event.button !== 0 || this.readonly) return;
      if (event.target.closest(".editor, button, a, input, label")) return;
      event.preventDefault();
      this.focus();
    });

    this.editor.addEventListener("input", (event) => {
      if (event.isComposing) return;
      this.normalizeSpaces();
      this.applyInlineMarkdown();
      this.handleInput();
      this.maybeMentions();
    });

    this.editor.addEventListener("keydown", (event) => this.handleKeydown(event));
    this.editor.addEventListener("keyup", (event) => {
      this.rememberCaret();
      if (!["ArrowUp", "ArrowDown", "Enter", "Tab", "Escape"].includes(event.key)) {
        this.maybeMentions();
      }
    });
    this.editor.addEventListener("mouseup", () => this.rememberCaret());
    this.editor.addEventListener("click", () => this.maybeMentions());
    this.editor.addEventListener("focus", () => this.syncUI());
    this.editor.addEventListener("blur", () => {
      setTimeout(() => {
        this.mentionMenu.close();
        this.syncUI();
      }, 0);
    });
    this.editor.addEventListener("wheel", () => this.mentionMenu.close(), {
      passive: true,
    });
    this.editor.addEventListener("paste", (event) => this.handlePaste(event));

    this.refs.composer.addEventListener("dragenter", (event) => {
      if (!this.allowAttachments || !this.hasDragFiles(event)) return;
      event.preventDefault();
      this.dragDepth += 1;
      this.refs.dropVeil.hidden = false;
      this.refs.composer.classList.add("is-dragging");
    });
    this.refs.composer.addEventListener("dragover", (event) => {
      if (!this.allowAttachments || !this.hasDragFiles(event)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "copy";
    });
    this.refs.composer.addEventListener("dragleave", () => {
      this.dragDepth = Math.max(0, this.dragDepth - 1);
      if (this.dragDepth === 0) this.hideDropVeil();
    });
    this.refs.composer.addEventListener("drop", (event) => {
      if (!this.allowAttachments || !this.hasDragFiles(event)) return;
      event.preventDefault();
      this.dragDepth = 0;
      this.hideDropVeil();
      this.addFiles(event.dataTransfer.files, {
        range: this.caretRangeAtPoint(event.clientX, event.clientY),
      });
    });

    this.refs.send.addEventListener("click", () => this.requestSend());
    this.refs.stop.addEventListener("click", () => this.requestStop());
    this.refs.file.addEventListener("change", () => {
      this.addFiles(this.refs.file.files);
      this.refs.file.value = "";
    });

    this.refs.attachments.addEventListener("click", (event) => {
      const action = event.target.closest("[data-att-action]")?.dataset.attAction;
      const id = event.target.closest("[data-att-id]")?.dataset.attId;
      if (!action || !id) return;
      if (action === "remove") this.removeAttachment(id);
      if (action === "retry") this.retryAttachment(id);
    });

    this.refs.queue.addEventListener("click", (event) => {
      if (event.target.closest(".queue-clear")) {
        this.clearQueue();
        return;
      }
      const remove = event.target.closest(".queue-remove");
      if (remove) this.removeQueued(remove.closest(".queue-item")?.dataset.queueId);
    });

    this.handleOutsidePointer = this.handleOutsidePointer.bind(this);
  }

  handleKeydown(event) {
    if (event.isComposing) return;
    if (this.mentionMenu.handleKey(event)) {
      event.preventDefault();
      return;
    }

    const mod = event.metaKey || event.ctrlKey;

    if (event.key === " " && !event.shiftKey && !event.altKey && !mod) {
      if (this.applyBlockMarkdownShortcut()) {
        event.preventDefault();
        return;
      }
    }

    if (mod && !event.altKey) {
      const key = event.key.toLowerCase();
      if (key === "b") {
        event.preventDefault();
        this.applyCommand("bold");
        return;
      }
      if (key === "i") {
        event.preventDefault();
        this.applyCommand("italic");
        return;
      }
      if (event.shiftKey && event.code === "Digit8") {
        event.preventDefault();
        this.applyCommand("insertUnorderedList");
        return;
      }
      if (event.shiftKey && event.code === "Digit7") {
        event.preventDefault();
        this.applyCommand("insertOrderedList");
        return;
      }
    }

    if (event.key === "Enter") {
      const mod = event.metaKey || event.ctrlKey;
      const submit =
        this.submitKey === "mod+enter"
          ? mod && !event.shiftKey
          : !event.shiftKey && this.submitOnEnter;
      // On touch keyboards Enter belongs to the text (a newline); the send
      // button sends instead. Set `submit-on-enter="false"` to opt out.
      if (!submit) return;
      event.preventDefault();
      if (this.submitKey === "mod+enter") {
        this.requestSend();
        return;
      }
      if (this.leaveHeading()) return;
      const anchor = this.selection()?.anchorNode;
      const listItem =
        anchor && this.editor.contains(anchor)
          ? (anchor.nodeType === Node.ELEMENT_NODE
              ? anchor
              : anchor.parentElement
            )?.closest("li")
          : null;
      if (listItem) {
        document.execCommand("insertParagraph");
        this.handleInput();
        return;
      }
      this.requestSend();
      return;
    }

    if (event.key === "Escape" && this.generating) {
      event.preventDefault();
      this.requestStop();
    }
  }

  blockForCaret(range) {
    let element =
      range.startContainer.nodeType === Node.ELEMENT_NODE
        ? range.startContainer
        : range.startContainer.parentElement;
    while (element && element !== this.editor) {
      if (["DIV", "P", "LI", "H1", "H2", "H3", "BLOCKQUOTE"].includes(element.tagName)) {
        return element;
      }
      element = element.parentElement;
    }
    return null;
  }

  applyBlockMarkdownShortcut() {
    if (this.readonly) return false;
    const range = this.caretRange();
    if (!range) return false;
    const block = this.blockForCaret(range);
    if (block && ["LI", "H1", "H2", "H3", "BLOCKQUOTE"].includes(block.tagName))
      return false;
    if (!block) {
      const hasBlocks = [...this.editor.children].some((element) =>
        ["DIV", "P", "LI", "UL", "OL", "H1", "H2", "H3", "BLOCKQUOTE"].includes(
          element.tagName,
        ),
      );
      if (hasBlocks) return false;
    }

    const source = block ?? this.editor;
    const pre = document.createRange();
    pre.selectNodeContents(source);
    pre.setEnd(range.endContainer, range.endOffset);
    const match = pre.toString().match(/^(#{1,3}|[-*+]|\d+\.)$/);
    if (!match) return false;
    pre.deleteContents();
    source.normalize();

    const token = match[1];
    const content = document.createDocumentFragment();
    while (source.firstChild) content.append(source.firstChild);

    let target;
    let caretHost;
    if (token.startsWith("#")) {
      target = document.createElement(`h${token.length}`);
      target.append(content);
      caretHost = target;
    } else {
      const ordered = /^\d+\.$/.test(token);
      target = document.createElement(ordered ? "ol" : "ul");
      if (ordered) {
        const start = Number(token.slice(0, -1));
        if (start > 1) target.setAttribute("start", String(start));
      }
      const item = document.createElement("li");
      item.append(content);
      target.append(item);
      caretHost = item;
    }

    if (block) block.replaceWith(target);
    else this.editor.append(target);

    const empty =
      !caretHost.firstChild ||
      (caretHost.childNodes.length === 1 &&
        caretHost.firstChild.nodeType === Node.TEXT_NODE &&
        caretHost.firstChild.nodeValue === "");
    let marker = null;
    if (empty) {
      caretHost.textContent = "";
      marker = document.createTextNode("\u200b");
      caretHost.append(marker);
    }

    this.handleInput();
    this.editor.focus({ preventScroll: true });
    const caret = document.createRange();
    if (marker) {
      caret.setStart(marker, 1);
    } else {
      caret.setStart(caretHost, 0);
    }
    caret.collapse(true);
    const selection = this.selection();
    selection?.removeAllRanges();
    selection?.addRange(caret);
    this.lastRange = caret.cloneRange();
    return true;
  }

  leaveHeading() {
    const range = this.caretRange();
    if (!range) return false;
    const element =
      range.startContainer.nodeType === Node.ELEMENT_NODE
        ? range.startContainer
        : range.startContainer.parentElement;
    const heading = element?.closest?.("h1, h2, h3");
    if (!heading || !this.editor.contains(heading)) return false;

    const paragraph = document.createElement("div");
    paragraph.append(document.createElement("br"));
    if (heading.textContent.replaceAll("\u200b", "").trim()) heading.after(paragraph);
    else heading.replaceWith(paragraph);

    this.handleInput();
    this.editor.focus({ preventScroll: true });
    const caret = document.createRange();
    caret.setStart(paragraph, 0);
    caret.collapse(true);
    const selection = this.selection();
    selection?.removeAllRanges();
    selection?.addRange(caret);
    this.lastRange = caret.cloneRange();
    return true;
  }

  applyInlineMarkdown() {
    if (this.readonly) return;
    const selection = this.selection();
    if (!selection?.rangeCount) return;
    const range = selection.getRangeAt(0);
    if (!range.collapsed) return;
    const node = range.startContainer;
    if (node.nodeType !== Node.TEXT_NODE || !this.editor.contains(node)) return;
    if (node.parentElement?.closest("code, .file-pill, .mention-pill")) return;

    const before = node.nodeValue.slice(0, range.startOffset);
    const rules = [
      {
        regex: /`([^`\n]+)`$/,
        tag: "code",
        inner: (match) => match[1],
        length: (match) => match[0].length,
      },
      {
        regex: /(\*\*|__)([^\s*_][^*_]*?)\1$/,
        tag: "b",
        inner: (match) => match[2],
        length: (match) => match[0].length,
      },
      {
        regex: /(^|[^*])\*([^\s*][^*]*?)\*$/,
        tag: "i",
        inner: (match) => match[2],
        length: (match) => match[2].length + 2,
      },
    ];

    for (const rule of rules) {
      const match = before.match(rule.regex);
      if (!match) continue;
      const inner = rule.inner(match);
      if (!inner || /^\s|\s$/.test(inner)) continue;
      const start = range.startOffset - rule.length(match);
      if (start < 0) continue;

      const target = document.createRange();
      target.setStart(node, start);
      target.setEnd(node, range.startOffset);
      target.deleteContents();
      const element = document.createElement(rule.tag);
      element.textContent = inner;
      target.insertNode(element);
      const spacer = document.createTextNode("\u200b");
      element.after(spacer);

      const caret = document.createRange();
      caret.setStart(spacer, 1);
      caret.collapse(true);
      selection.removeAllRanges();
      selection.addRange(caret);
      this.lastRange = caret.cloneRange();
      return;
    }
  }

  normalizeSpaces() {
    const selection = this.selection();
    let caret = null;
    if (selection?.rangeCount) {
      const current = selection.getRangeAt(0);
      if (current.collapsed && this.editor.contains(current.startContainer)) {
        caret = { node: current.startContainer, offset: current.startOffset };
      }
    }
    let changed = false;

    const walker = document.createTreeWalker(this.editor, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (node.parentElement?.closest("code, .file-pill, .mention-pill")) continue;
      if (!/[ \t]{2,}/.test(node.nodeValue)) continue;
      const value = node.nodeValue;
      const next = value.replace(/[ \t]{2,}/g, " ");
      if (caret?.node === node) {
        caret.offset = value.slice(0, caret.offset).replace(/[ \t]{2,}/g, " ").length;
      }
      node.nodeValue = next;
      changed = true;
    }

    if (!changed || !caret || !this.editor.contains(caret.node) || !selection) return;
    const next = document.createRange();
    next.setStart(caret.node, Math.min(caret.offset, caret.node.nodeValue.length));
    next.collapse(true);
    selection.removeAllRanges();
    selection.addRange(next);
  }

  applyCommand(command) {
    const offsets = this.selectionOffsets();
    this.editor.focus({ preventScroll: true });
    document.execCommand("styleWithCSS", false, "false");
    document.execCommand(command);
    if (offsets) this.restoreOffsets(offsets);
    this.handleInput();
  }

  selectionOffsets() {
    const selection = this.selection();
    if (!selection?.rangeCount) return null;
    const range = selection.getRangeAt(0);
    if (
      !this.editor.contains(range.startContainer) ||
      !this.editor.contains(range.endContainer)
    )
      return null;
    return {
      start: this.textOffset(range.startContainer, range.startOffset),
      end: this.textOffset(range.endContainer, range.endOffset),
    };
  }

  textOffset(node, offset) {
    const pre = document.createRange();
    pre.selectNodeContents(this.editor);
    pre.setEnd(node, offset);
    return pre.toString().length;
  }

  restoreOffsets({ start, end }) {
    const selection = this.selection();
    if (!selection) return;
    const range = this.rangeFromOffsets(start, end);
    selection.removeAllRanges();
    selection.addRange(range);
    this.editor.focus({ preventScroll: true });
  }

  handleInput() {
    this.syncAttachmentTray();
    this.syncUI();
    this.saveTimer();
  }

  handleOutsidePointer(event) {
    if (!this.mentionMenu.isOpen) return;
    if (event.composedPath().includes(this.mentionMenu.element)) return;
    this.mentionMenu.close();
  }

  handlePaste(event) {
    const files = [...(event.clipboardData?.files ?? [])];
    if (files.length) {
      if (!this.allowAttachments) return;
      event.preventDefault();
      this.addFiles(files);
      return;
    }

    event.preventDefault();
    const text = event.clipboardData?.getData("text/plain") ?? "";
    if (!text) return;
    document.execCommand("insertText", false, text);
    this.handleInput();
    this.maybeMentions();
  }

  hasDragFiles(event) {
    return [...(event.dataTransfer?.types ?? [])].includes("Files");
  }

  hideDropVeil() {
    this.dragDepth = 0;
    this.refs.dropVeil.hidden = true;
    this.refs.composer.classList.remove("is-dragging");
  }

  /* ------------------------------------------------------------------ send */

  requestSend() {
    if (!this.canSend) return;
    const wasQueued = this.generating;
    const payload = this.buildPayload();
    this.clearContent();
    this.editor.focus({ preventScroll: true });

    if (wasQueued) {
      const queued = { ...payload, id: uid("queue"), queuedAt: Date.now() };
      this.queue.push(queued);
      this.renderQueue();
      this.emit("composer-queue", {
        ...payload,
        queueLength: this.queue.length,
      });
      this.emitQueueChange();
      this.renderStatus();
      return;
    }

    this.emit("composer-send", payload);
  }

  buildPayload() {
    const attachments = this.attachments
      .filter((attachment) => attachment.status === "complete")
      .map((attachment) => ({
        id: attachment.id,
        name: attachment.name,
        size: attachment.size,
        type: attachment.type,
        url: attachment.url,
        preview: attachment.preview,
      }));

    return {
      markdown: this.markdown,
      html: this.editor.innerHTML,
      attachments,
    };
  }

  requestStop() {
    this.emit("composer-stop", {});
  }

  clearContent() {
    this.mentionMenu.close();
    this.abortUploads();
    this.editor.innerHTML = "";
    this.attachments = [];
    this.renderAttachments();
    this.syncUI();
    this.saveTimer.cancel();
    this.persistDraft();
  }

  /* -------------------------------------------------------------- attachments */

  abortUploads() {
    for (const attachment of this.attachments) {
      attachment.controller?.abort();
      attachment.controller = null;
    }
  }

  resumeUploads() {
    for (const attachment of this.attachments) {
      if (attachment.status === "uploading" && !attachment.controller)
        this.startUpload(attachment);
    }
  }

  readPreview(attachment) {
    const reader = new FileReader();
    reader.onload = () => {
      attachment.preview = String(reader.result);
      if (this.attachments.includes(attachment)) {
        this.updateAttachmentPills(attachment);
        if (attachment.status === "complete") this.renderAttachments();
      }
      this.saveTimer();
    };
    reader.readAsDataURL(attachment.file);
  }

  startUpload(attachment) {
    attachment.status = "uploading";
    attachment.progress = 0;
    attachment.error = null;
    attachment.controller = new AbortController();
    this.syncAttachmentTray();
    this.updateAttachmentPills(attachment);
    this.syncUI();
    this.renderStatus();

    if (!this.uploader) {
      attachment.status = "complete";
      attachment.progress = 100;
      attachment.url = URL.createObjectURL(attachment.file);
      this.createdUrls.add(attachment.url);
      attachment.controller = null;
      this.finishUpload(attachment);
      return;
    }

    const controller = attachment.controller;
    const onProgress = (value) => {
      if (controller.signal.aborted || !this.attachments.includes(attachment)) return;
      attachment.progress = clamp(Number(value) || 0, 0, 100);
      this.updateAttachmentProgress(attachment);
      this.renderStatus();
    };

    Promise.resolve(
      this.uploader(attachment.file, { onProgress, signal: controller.signal }),
    )
      .then((result) => {
        if (controller.signal.aborted) return;
        attachment.status = "complete";
        attachment.progress = 100;
        attachment.url =
          typeof result === "string"
            ? result
            : (result?.url ?? attachment.preview ?? null);
        attachment.controller = null;
        this.finishUpload(attachment);
      })
      .catch((error) => {
        if (controller.signal.aborted || error?.name === "AbortError") return;
        attachment.status = "error";
        attachment.error = error?.message || "Upload failed.";
        attachment.retryable = true;
        attachment.controller = null;
        this.syncAttachmentTray();
        this.updateAttachmentPills(attachment);
        this.syncUI();
        this.saveTimer();
        this.renderStatus();
        this.emit("composer-attachment-error", {
          name: attachment.name,
          message: attachment.error,
        });
      });
  }

  finishUpload(attachment) {
    if (!this.attachments.includes(attachment)) return;
    this.syncAttachmentTray();
    this.updateAttachmentPills(attachment);
    this.syncUI();
    this.saveTimer();
    this.renderStatus();
  }

  updateAttachmentProgress(attachment) {
    const chip = [...this.refs.attachments.querySelectorAll("[data-att-id]")].find(
      (element) => element.dataset.attId === attachment.id,
    );
    if (!chip) return;
    chip.style.setProperty("--att-progress", `${clamp(attachment.progress, 0, 100)}%`);
    const meta = chip.querySelector(".att-meta-text");
    if (meta)
      meta.textContent = `${formatBytes(attachment.size)} · Uploading ${Math.round(attachment.progress)}%`;
  }

  removeAttachment(id) {
    const attachment = this.attachments.find((entry) => entry.id === id);
    if (!attachment) return;
    attachment.controller?.abort();
    attachment.controller = null;
    if (attachment.url && this.createdUrls.has(attachment.url)) {
      URL.revokeObjectURL(attachment.url);
      this.createdUrls.delete(attachment.url);
    }
    this.removeFilePills(id);
    this.attachments = this.attachments.filter((entry) => entry.id !== id);
    this.renderAttachments();
    this.syncUI();
    this.saveTimer();
    this.renderStatus();
  }

  retryAttachment(id) {
    const attachment = this.attachments.find((entry) => entry.id === id);
    if (!attachment || !attachment.file) return;
    if (attachment.size > this.maxFileSize) return;
    this.startUpload(attachment);
  }

  renderAttachments() {
    if (!this.allowAttachments) {
      this.refs.attachments.hidden = true;
      this.refs.attachments.innerHTML = "";
      return;
    }
    this.lastTraySignature = this.attachmentTraySignature();
    this.refs.attach.classList.toggle("has-files", this.attachments.length > 0);
    const referenced = this.referencedFileIds();
    const visible = this.readonly
      ? []
      : this.attachments.filter(
          (attachment) =>
            attachment.status !== "complete" || !referenced.has(attachment.id),
        );
    if (!visible.length) {
      this.refs.attachments.hidden = true;
      this.refs.attachments.innerHTML = "";
      return;
    }
    this.refs.attachments.hidden = false;
    this.refs.attachments.innerHTML = visible.map(attachmentChipHtml).join("");
  }

  /* ------------------------------------------------------------------ queue */

  scheduleFlush() {
    this.cancelFlush();
    if (!this.queue.length || this.readonly || this.generating) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.flushNext();
    }, 650);
  }

  cancelFlush() {
    clearTimeout(this.flushTimer);
    this.flushTimer = null;
  }

  flushNext() {
    if (this.readonly || this.generating || !this.queue.length) return;
    const item = this.queue.shift();
    this.renderQueue();
    this.emitQueueChange();
    this.emit("composer-send", {
      markdown: item.markdown,
      html: item.html,
      attachments: item.attachments,
      queued: true,
    });
  }

  removeQueued(id) {
    if (!id) return;
    this.queue = this.queue.filter((item) => item.id !== id);
    this.renderQueue();
    this.emitQueueChange();
    if (!this.queue.length) this.cancelFlush();
    this.renderStatus();
  }

  renderQueue() {
    const count = this.queue.length;
    this.refs.queue.hidden = this.readonly || !count;
    if (!count) {
      this.refs.queueList.innerHTML = "";
      return;
    }

    this.refs.queueTitle.textContent = `${count} ${count === 1 ? "message" : "messages"} queued`;
    this.refs.queueClear.hidden = count < 2;
    this.refs.queueList.innerHTML = this.queue
      .map((item, index) => {
        const attachments = item.attachments?.length ?? 0;
        return `
          <div class="queue-item" data-queue-id="${item.id}">
            <span class="queue-num">${index + 1}</span>
            <span class="queue-text" title="${escapeHtml(queuePreview(item))}">${escapeHtml(queuePreview(item))}</span>
            ${attachments ? `<span class="queue-files">${attachments} file${attachments === 1 ? "" : "s"}</span>` : ""}
            <button class="queue-remove" type="button" aria-label="Remove queued message">${icon("x")}</button>
          </div>`;
      })
      .join("");
  }

  emitQueueChange() {
    this.emit("composer-queue-change", {
      queue: this.queue.map((item) => ({
        id: item.id,
        preview: queuePreview(item),
        attachmentCount: item.attachments?.length ?? 0,
      })),
    });
  }

  /* ----------------------------------------------------------------- status */

  displayStatus() {
    if (this.dictationStateValue === "starting") {
      return { kind: "dictation", text: "Starting microphone" };
    }
    if (this.dictationStateValue === "recording") {
      return {
        kind: "dictation",
        text: "Listening",
        startedAt: this.dictationStartedAt || Date.now(),
      };
    }
    if (this.dictationStateValue === "transcribing") {
      return { kind: "transcribing", text: "Transcribing" };
    }

    const uploading = this.attachments.filter(
      (attachment) => attachment.status === "uploading",
    );
    if (uploading.length) {
      const progress = Math.round(
        uploading.reduce((sum, attachment) => sum + attachment.progress, 0) /
          uploading.length,
      );
      return {
        kind: "uploading",
        text: `Uploading ${uploading.length} file${uploading.length === 1 ? "" : "s"}`,
        progress,
      };
    }

    if (this.statusValue) return this.statusValue;

    if (this.generating) {
      return {
        kind: "thinking",
        text: "Thinking",
        startedAt: this.generatingSince || Date.now(),
      };
    }

    if (this.queue.length) {
      return { kind: "queued", text: "Sending next" };
    }

    return null;
  }

  renderStatus() {
    const status = this.displayStatus();
    const queued = this.queue.length;
    this.refs.status.hidden = !status;
    this.refs.statusQueued.hidden = !queued || status?.kind === "queued";
    this.refs.statusQueued.textContent = queued ? `· ${queued} queued` : "";
    if (!status) return;

    const kind = status.kind ?? "custom";
    const busy = ["thinking", "tool", "writing"].includes(kind);
    const timed = busy || kind === "dictation";

    let glyph = icon("spark");
    if (kind === "uploading") glyph = icon("upload");
    if (kind === "dictation") glyph = icon("mic");
    if (kind === "transcribing") glyph = '<span class="spinner"></span>';
    if (busy) glyph = '<span class="spinner"></span>';

    const ellipsis =
      busy && !/[.…]$/.test(status.text ?? "")
        ? '<span class="ellipsis" aria-hidden="true"><i>.</i><i>.</i><i>.</i></span>'
        : "";
    const text = `${escapeHtml(status.text ?? "")}${ellipsis}`;
    const markup = `${glyph}\u0000${text}`;

    if (this.lastStatusMarkup !== markup) {
      this.lastStatusMarkup = markup;
      this.refs.statusIcon.innerHTML = glyph;
      this.refs.statusText.innerHTML = text;
      this.refs.statusText.title = status.text ?? "";
    }

    if (kind === "uploading") {
      this.refs.statusTime.textContent = `${Math.round(status.progress ?? 0)}%`;
    } else if (timed && status.startedAt) {
      this.refs.statusTime.textContent = formatElapsed(Date.now() - status.startedAt);
    } else {
      this.refs.statusTime.textContent = "";
    }
  }

  /* ---------------------------------------------------------------- mentions */

  maybeMentions() {
    if (this.readonly) return;
    const range = this.caretRange();
    if (!range) {
      this.mentionMenu.close();
      return;
    }

    const before = this.textBeforeCaret(range);
    const match = before.match(/(?:^|[^\w@])@([^\s@]{0,32})$/u);
    if (!match) {
      this.mentionMenu.close();
      return;
    }

    const referenced = this.referencedFileIds();
    const files = this.attachments
      .filter(
        (attachment) =>
          attachment.status === "complete" && !referenced.has(attachment.id),
      )
      .map((attachment) => ({
        id: attachment.id,
        name: attachment.name,
        size: attachment.size,
        type: attachment.type,
      }));

    if (!this.sources.people.length && !this.sources.documents.length && !files.length) {
      this.mentionMenu.close();
      return;
    }

    this.mentionMenu.sources = {
      people: this.sources.people,
      documents: this.sources.documents,
      files,
    };
    this.mentionMenu.open(match[1], this.caretRect(range), this.mode);
  }

  caretRange() {
    const selection = this.selection();
    if (!selection?.rangeCount) return null;
    const range = selection.getRangeAt(0);
    if (!range.collapsed) return null;
    if (!this.editor.contains(range.endContainer)) return null;
    return range;
  }

  caretRect(range) {
    const rect = range.getBoundingClientRect();
    if (rect.width || rect.height) return rect;
    const editorRect = this.editor.getBoundingClientRect();
    return new DOMRect(editorRect.left + 2, editorRect.top + 4, 1, 18);
  }

  textBeforeCaret(range) {
    const pre = document.createRange();
    pre.selectNodeContents(this.editor);
    pre.setEnd(range.endContainer, range.endOffset);
    return pre.toString();
  }

  rangeFromOffsets(start, end) {
    const walker = document.createTreeWalker(this.editor, NodeFilter.SHOW_TEXT);
    let position = 0;
    let startNode = null;
    let startOffset = 0;
    let endNode = null;
    let endOffset = 0;

    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const length = node.nodeValue.length;
      if (!startNode && position + length >= start) {
        startNode = node;
        startOffset = Math.max(0, start - position);
      }
      if (!endNode && position + length >= end) {
        endNode = node;
        endOffset = Math.max(0, end - position);
      }
      position += length;
      if (startNode && endNode) break;
    }

    if (!startNode) startNode = this.editor;
    if (!endNode) endNode = this.editor;

    const range = document.createRange();
    range.setStart(startNode, startOffset);
    range.setEnd(endNode, endOffset);
    return range;
  }

  insertMention(item) {
    const range = this.caretRange();
    if (!range) return;

    const before = this.textBeforeCaret(range);
    const at = before.lastIndexOf("@");
    if (at < 0) return;

    const deleteRange = this.rangeFromOffsets(at, before.length);
    deleteRange.deleteContents();

    if (item.kind === "file") {
      const attachment = this.attachments.find((entry) => entry.id === item.id);
      if (!attachment) return;
      const pill = createFilePill(attachment);
      deleteRange.insertNode(pill);
      const space = document.createTextNode(" ");
      pill.after(space);

      this.editor.focus({ preventScroll: true });
      const caret = document.createRange();
      caret.setStart(space, 1);
      caret.collapse(true);
      const selection = this.selection();
      selection?.removeAllRanges();
      selection?.addRange(caret);
      this.normalizeSpaces();
      this.lastRange = this.caretRange() ?? caret.cloneRange();

      this.handleInput();
      this.mentionMenu.close();
      return;
    }

    const label = item.kind === "doc" ? item.title : item.name;
    const pill = createMentionPill({
      kind: item.kind,
      id: item.id,
      label,
      color: item.color,
      initials: item.initials,
    });

    deleteRange.insertNode(pill);
    const space = document.createTextNode(" ");
    pill.after(space);

    this.editor.focus({ preventScroll: true });
    const caret = document.createRange();
    caret.setStart(space, 1);
    caret.collapse(true);
    const selection = this.selection();
    selection?.removeAllRanges();
    selection?.addRange(caret);
    this.normalizeSpaces();
    this.lastRange = this.caretRange() ?? caret.cloneRange();

    this.handleInput();
    this.mentionMenu.close();
  }

  /* ------------------------------------------------------------ persistence */

  applyPersistKey(next) {
    if (next === this.persistKeyValue) return;
    this.saveTimer.cancel();
    if (this.persistKeyValue) this.persistDraft();
    this.persistKeyValue = next;
    this.loadedKey = null;
    this.lastDraftState = null;
    if (this.isConnected) this.loadPersistedDraft();
  }

  storageKey() {
    return `${DRAFT_PREFIX}${this.persistKeyValue}`;
  }

  serializableAttachments() {
    return this.attachments
      .filter((attachment) => attachment.status === "complete")
      .map((attachment) => ({
        id: attachment.id,
        name: attachment.name,
        size: attachment.size,
        type: attachment.type,
        url: attachment.url,
        preview: attachment.preview,
      }));
  }

  storedAttachments() {
    return this.serializableAttachments().map((attachment) => ({
      id: attachment.id,
      name: attachment.name,
      size: attachment.size,
      type: attachment.type,
      url: attachment.url?.startsWith("blob:") ? null : attachment.url,
    }));
  }

  storedHtml() {
    const clone = this.editor.cloneNode(true);
    for (const pill of clone.querySelectorAll("[data-file-id]")) pill.replaceChildren();
    return clone.innerHTML;
  }

  persistDraft() {
    if (!this.persistKeyValue || this.hydrating) return;

    const html = this.storedHtml();
    const hasText = this.editor.textContent.replaceAll("\u200b", "").trim().length > 0;
    const attachments = this.storedAttachments();
    const hasDraft = hasText || attachments.length > 0;

    try {
      if (hasDraft) {
        localStorage.setItem(
          this.storageKey(),
          JSON.stringify({ html, attachments, savedAt: Date.now() }),
        );
      } else {
        localStorage.removeItem(this.storageKey());
      }
    } catch {
      // Storage can be unavailable or full; the draft stays in memory.
    }

    this.setDraftState(hasDraft);
  }

  setDraftState(hasDraft) {
    if (this.lastDraftState === hasDraft) return;
    this.lastDraftState = hasDraft;
    this.emit("composer-draft-change", {
      key: this.persistKeyValue,
      hasDraft,
    });
  }

  loadPersistedDraft() {
    if (!this.persistKeyValue || this.loadedKey === this.persistKeyValue) return;
    this.loadedKey = this.persistKeyValue;
    this.hydrating = true;

    let draft = null;
    try {
      const raw = localStorage.getItem(this.storageKey());
      if (raw) draft = JSON.parse(raw);
    } catch {
      draft = null;
    }

    this.cancelFlush();
    this.mentionMenu.close();
    const hadQueue = this.queue.length > 0;
    this.abortUploads();
    this.queue = [];
    this.attachments = [];
    this.editor.innerHTML = "";

    if (draft) {
      this.editor.innerHTML = sanitizeEditorHtml(draft.html ?? "");
      this.attachments = (draft.attachments ?? []).map((attachment) => ({
        id: attachment.id ?? uid("att"),
        file: null,
        name: attachment.name ?? "Attachment",
        size: attachment.size ?? 0,
        type: attachment.type ?? "",
        status: "complete",
        progress: 100,
        url: attachment.url ?? attachment.preview ?? null,
        preview: attachment.preview ?? null,
        error: null,
        retryable: false,
        controller: null,
      }));
    }

    this.hydrateFilePills();
    this.hydrating = false;
    this.renderAttachments();
    this.renderQueue();
    this.syncUI();
    this.renderStatus();
    if (hadQueue) this.emitQueueChange();
    this.setDraftState(Boolean(draft));
    this.saveTimer.cancel();
  }

  emit(name, detail) {
    this.dispatchEvent(new CustomEvent(name, { detail, bubbles: true, composed: true }));
  }
}

export function defineHearthComposer(tagName = "hearth-composer") {
  if (!customElements.get(tagName)) customElements.define(tagName, HearthComposer);
}
