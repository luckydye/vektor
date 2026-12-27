# Composer

A rich, chat-ready message composer built as a dependency-free custom element.
It renders in shadow DOM, ships its own styles, and exposes CSS custom properties
and `part`s so a host app can theme it without forking it.

- Markdown editing with **bold**, *italic*, bullet lists and ordered lists
- Implicit Markdown: `## ` becomes a heading, `- ` / `1. ` become lists,
  `**bold**`, `*italic*` and `` `code` `` format as you type
- No formatting toolbar — formatting is Markdown or keyboard shortcuts
- Auto-growing editor with a real placeholder
- Attachments inserted as inline references at the caret (or drop point), so
  files can sit inside a sentence like a mention. Files that are not in the
  message stay in the tray above the composer and appear under Files in the
  `@` menu.
- Attachments via button, drag & drop and paste, with upload progress,
  inline errors and retry
- `@` mentions for people, documents, and unplaced attachments (under Files),
  inserted as non-editable pills
- Send, stop, and an automatic queue while a response is generating
- Per-session drafts persisted to `localStorage`
- Read-only mode and a status line for thinking / running tools / writing
- Keyboard: `Enter` sends, `Shift+Enter` newline, `Ctrl/⌘ B`, `Ctrl/⌘ I`,
  `Ctrl/⌘ ⇧ 8`, `Ctrl/⌘ ⇧ 7`, `Esc` stops a generation. Set
  `submit-on-enter="false"` on touch layouts so `Enter` inserts a newline and
  the send button submits instead. `submit-key="mod+enter"` keeps `Enter` for
  newlines and sends on `Ctrl/⌘+Enter` (for comment boxes).
- `allow-attachments="false"` hides the attach button, the tray and drop/paste
  handling for composers that cannot upload (comments).
- `allow-dictation` shows a microphone button that emits `composer-dictate`
  instead of recording itself. The host owns the microphone: set `dictationState`
  to `starting`, `recording` or `transcribing` to paint the button and the
  status line, and call `insertText()` with the transcript.

## Use it

The sources live in `components/composer/`; Vektor imports them through
`ChatComposer.tsx`, which lazily registers the element in the browser.

```js
import { HearthComposer, defineHearthComposer } from "#components/composer/index.js";
defineHearthComposer(); // or customElements.define('my-composer', HearthComposer)
```

```html
<hearth-composer
  mode="bot"
  placeholder="Ask Hearth anything…"
  persist-key="chat:hearth"
></hearth-composer>
```

Importing the entry point from the browser registers the element. It must not
be imported during SSR, because the class extends `HTMLElement` at module
scope.

### Mention sources and uploads

```js
const composer = document.querySelector('hearth-composer');

composer.mentionSources = {
  people: [{ id: 'ada', name: 'Ada Chen', handle: 'ada', role: 'Design', color: '#f5a97f' }],
  documents: [{ id: 'doc-1', title: 'Composer spec', type: 'Spec', meta: 'Edited today' }],
};

composer.upload = async (file, { onProgress, signal }) => {
  // Progress is 0–100. Abort via signal when the host removes the file.
  const body = new FormData();
  body.append('file', file);
  const response = await fetch('/api/uploads', { method: 'POST', body, signal });
  if (!response.ok) throw new Error('Upload failed.');
  return response.json(); // { url: string }
};
```

Without an `upload` callback, files are treated as local blobs (`URL.createObjectURL`)
so local previews work offline.

Attachments are part of the message body, not a sidecar. Adding a file inserts a
non-editable pill at the caret (or the drop point) and serializes to
`[name](file:<id>)`; the matching file object is also included in `attachments`.
Deleting the inline pill with Backspace removes it from the message but keeps the
file in the tray above the composer. Open the `@` menu and pick the file under
Files to insert it into the text again. Removing the chip above deletes the
attachment.

To render sent messages with the same inline references:

```js
import { renderMarkdown } from "#components/composer/index.js";

const files = Object.fromEntries(message.attachments.map((file) => [file.id, file]));
messageEl.innerHTML = renderMarkdown(message.markdown, { files });
```

`files` is optional; without it, file references render with a generic file icon
and the label from the Markdown.

### Sending and generating

```js
composer.addEventListener('composer-send', async (event) => {
  const { markdown, html, attachments, queued } = event.detail;
  if (queued) {
    // A queued message that was flushed automatically.
  }
  composer.generating = true;
  composer.status = { kind: 'thinking', text: 'Thinking', startedAt: Date.now() };
  // ...stream a reply...
  composer.status = { kind: 'tool', text: 'Running tool · Searching docs' };
  composer.status = null;
  composer.generating = false; // queued messages flush ~650 ms later
});

composer.addEventListener('composer-stop', () => {
  composer.generating = false;
  // cancel the running generation; queued messages will send next
});
```

While `generating` is set, `Enter` (or the send button) queues the message
instead of sending it. Queued messages live in a visible stack above the editor
and flush one at a time after generation ends. Set `generating = true` again in
the `composer-send` handler for a flushed item to hold the rest of the queue.

### Drafts, content and rewind

Set `persist-key` to a stable per-conversation value. The composer stores the
editor HTML and attachment metadata under `hearth-composer:draft:<key>`.
Previews and blob URLs are session-only and are not stored, so drafts stay
small even after pasting screenshots. `clear()` clears the editor and saved
draft.

For normal host integration you rarely need the draft snapshot at all:

```js
composer.value = 'Draft saved.';
composer.value; // serialized Markdown

composer.setContent({
  markdown: 'Hello **world**',
  attachments: message.attachments,
});
```

`value` sets Markdown and leaves existing completed attachments in place.
`setContent` performs a full replacement of text and attachments; it does not
focus the editor unless you pass `{ focus: true }`.

To restore a message or draft, use the same shape:

```js
composer.restoreDraft(
  { html: message.html, attachments: message.attachments },
  { focus: true },
);
```

`restoreDraft` sanitizes the HTML and rebuilds mention pills from their data
attributes, so rewind can restore text, mentions and files in one call. When
only Markdown is available, it renders the Markdown first — headings, lists and
inline file references become real editor content.

## API

### Attributes

| Attribute | Description |
| --- | --- |
| `placeholder` | Placeholder text for the empty editor. |
| `mode` | `channel` (default) or `bot`. Passed to mention sources/renderers. |
| `readonly` | Hides the editor and shows a read-only notice. |
| `readonly-text` | Notice shown in read-only mode. |
| `generating` | Reflected flag; sends become queued sends while set. |
| `persist-key` | Enables per-session draft persistence. |
| `max-file-size` | Maximum attachment size in bytes (default `10485760`). |
| `accept` | `accept` attribute for the hidden file input. |
| `allow-dictation` | Shows the microphone button (off by default). |

### Properties

| Property | Description |
| --- | --- |
| `placeholder` | Placeholder text. |
| `readonlyText` | Notice shown in read-only mode. |
| `accept` | `accept` attribute for the file picker. |
| `maxFileSize` | Maximum attachment size in bytes. |
| `mentionSources` | `{ people: [], documents: [] }` used by the `@` menu. |
| `upload` | `(file, { onProgress, signal }) => Promise<{ url } \| string>`. |
| `status` | A string, or `{ kind, text, startedAt?, progress? }`. `null` clears it. |
| `generating` | Boolean mirror of the `generating` attribute. |
| `readonly` | Boolean mirror of the `readonly` attribute. |
| `persistKey` | Current draft key. |
| `markdown` | Serialized Markdown of the editor. |
| `html` | Current editor HTML. |
| `value` | Markdown shortcut for getting/setting the message text. |
| `draft` | `{ html, markdown, attachments }` snapshot. |
| `attachmentList` | Read-only copies of the current attachments. |
| `queuedMessages` | Read-only copies of the queued payloads. |
| `canSend` | True when there is sendable text or a completed file and no upload is running. |
| `allowDictation` | Boolean mirror of the `allow-dictation` attribute. |
| `dictationState` | `idle`, `starting`, `recording` or `transcribing`; drives the mic button and status line. |

### Methods

| Method | Description |
| --- | --- |
| `focus()` | Focus the editor and place the caret at the end. |
| `refresh()` | Re-measure height and repaint the status line. |
| `clear()` | Clear text, attachments and the stored draft. |
| `send()` | Send or queue the current message; returns whether it was accepted. |
| `stop()` | Emit `composer-stop` while generating; returns whether it was generating. |
| `clearQueue()` | Drop every queued message. |
| `flushQueue()` | Send the next queued message immediately. |
| `addFiles(files)` | Add files as if they were dropped or pasted. |
| `insertText(text)` | Insert plain text at the caret (or the end) and refresh the draft. |
| `setContent(content, { focus })` | Replace text and attachments from `{ markdown, html, attachments }`. |
| `restoreDraft(draft, { focus })` | Restore a draft/message snapshot and persist it. |

Type declarations ship with the package (`src/index.d.ts`), including the custom
event map and the `HTMLElementTagNameMap` entry.

### Events

All events bubble and are composed.

| Event | `detail` |
| --- | --- |
| `composer-send` | `{ markdown, html, attachments, queued? }` |
| `composer-stop` | `{}` |
| `composer-queue` | `{ markdown, html, attachments, queueLength }` |
| `composer-queue-change` | `{ queue: [{ id, preview, attachmentCount }] }` |
| `composer-draft-change` | `{ key, hasDraft }` |
| `composer-attachment-error` | `{ name, message }` |
| `composer-dictate` | `{}` — the mic button was clicked; the host toggles recording. |

## Theming

The component uses `:host` custom properties:

```
--hc-accent, --hc-accent-2, --hc-accent-ink
--hc-bg, --hc-bg-2
--hc-text, --hc-muted, --hc-faint
--hc-border, --hc-border-strong

--hc-danger, --hc-good
--hc-radius, --hc-idle-height
--hc-font, --hc-mono
```

Exposed parts: `composer`, `attachments`, `footer`, `status`,
`queue`, `readonly`, `mention-menu`.

```css
hearth-composer {
  --hc-accent: #5eead4;
  --hc-radius: 14px;
}

hearth-composer::part(composer) {
  border-color: rgba(94, 234, 212, 0.25);
}
```
