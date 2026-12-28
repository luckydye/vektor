export const styles = `
:host {
  --hc-accent: #a78bfa;
  --hc-accent-2: #7c6cf7;
  --hc-accent-ink: #171225;
  --hc-bg: #15171f;
  --hc-bg-2: #12141b;
  --hc-text: #e9ebf3;
  --hc-muted: #9195a6;
  --hc-faint: #686d80;
  --hc-border: rgba(255, 255, 255, 0.075);
  --hc-border-strong: rgba(255, 255, 255, 0.14);
  --hc-danger: #fb7185;
  --hc-good: #4ade80;
  --hc-radius: 18px;
  --hc-font: inherit;
  --hc-mono: ui-monospace, "SF Mono", SFMono-Regular, Menlo, Consolas, monospace;
  display: block;
  position: relative;
  min-width: 0;
  color: var(--hc-text);
  font-family: var(--hc-font);
  -webkit-font-smoothing: antialiased;
}

*,
*::before,
*::after {
  box-sizing: border-box;
}

[hidden] {
  display: none !important;
}

:host([hidden]) {
  display: none !important;
}

button {
  font-family: inherit;
}

button:focus-visible {
  outline: 2px solid color-mix(in srgb, var(--hc-accent) 65%, transparent);
  outline-offset: 1px;
}

.wrap {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
}

/* ---------------------------------------------------------------- composer */

.composer {
  position: relative;
  background: var(--hc-bg);
  border: 1px solid var(--hc-border);
  border-radius: var(--hc-radius);
  box-shadow:
    0 1px 2px color-mix(in srgb, #000 4%, transparent),
    0 16px 40px -28px color-mix(in srgb, #000 32%, transparent);
  transition:
    border-color 180ms ease,
    box-shadow 180ms ease,
    background-color 180ms ease;
}

.composer:focus-within {
  border-color: color-mix(in srgb, var(--hc-accent) 42%, var(--hc-border));
  box-shadow:
    0 0 0 3px color-mix(in srgb, var(--hc-accent) 9%, transparent),
    0 16px 40px -28px color-mix(in srgb, #000 32%, transparent);
}

.composer.is-dragging {
  border-color: color-mix(in srgb, var(--hc-accent) 60%, transparent);
}

/* ------------------------------------------------------------------ editor */

.editor-wrap {
  position: relative;
  padding: 12px 16px 9px;
}

.editor {
  min-height: 26px;
  max-height: 224px;
  padding: 0;
  overflow-y: auto;
  outline: none;
  color: var(--hc-text);
  font-size: 14.5px;
  line-height: 1.66;
  letter-spacing: -0.002em;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  caret-color: var(--hc-accent);
}

.editor[contenteditable="false"] {
  cursor: default;
}

.placeholder {
  position: absolute;
  top: 14px;
  left: 16px;
  right: 16px;
  color: var(--hc-faint);
  font-size: 14.5px;
  line-height: 1.66;
  pointer-events: none;
  user-select: none;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.editor p {
  margin: 0;
}

.editor h1,
.editor h2,
.editor h3 {
  margin: 2px 0;
  color: var(--hc-text);
  font-weight: 650;
  line-height: 1.3;
  letter-spacing: -0.01em;
}

.editor h1 {
  font-size: 1.5em;
}

.editor h2 {
  font-size: 1.3em;
}

.editor h3 {
  font-size: 1.15em;
}

.editor blockquote {
  margin: 2px 0;
  padding-left: 10px;
  border-left: 2px solid color-mix(in srgb, var(--hc-accent) 40%, transparent);
  color: var(--hc-muted);
}

.editor div:empty::after {
  content: "";
  display: inline-block;
}

.editor ul,
.editor ol {
  margin: 1px 0;
  padding-left: 21px;
}

.editor li {
  margin: 1px 0;
}

.editor ul {
  list-style: disc;
}

.editor ol {
  list-style: decimal;
}

.editor li::marker {
  color: var(--hc-muted);
}

.editor strong,
.editor b {
  font-weight: 650;
}

.editor em,
.editor i {
  font-style: italic;
}

.editor a {
  color: var(--hc-accent);
  text-decoration: underline;
  text-underline-offset: 2px;
}

.editor code {
  padding: 1px 4px;
  border-radius: 4px;
  background: color-mix(in srgb, var(--hc-text) 7%, transparent);
  color: color-mix(in srgb, var(--hc-accent) 55%, var(--hc-text));
  font-family: var(--hc-mono);
  font-size: 0.88em;
}

.editor::-webkit-scrollbar,
.attachments::-webkit-scrollbar,
.queue-list::-webkit-scrollbar,
.mention-menu::-webkit-scrollbar {
  width: 6px;
}

.editor::-webkit-scrollbar-thumb,
.attachments::-webkit-scrollbar-thumb,
.queue-list::-webkit-scrollbar-thumb,
.mention-menu::-webkit-scrollbar-thumb {
  background: color-mix(in srgb, var(--hc-text) 15%, transparent);
  border-radius: 3px;
}

::selection {
  background: color-mix(in srgb, var(--hc-accent) 28%, transparent);
}

/* ----------------------------------------------------------------- mentions */

.mention-pill {
  position: relative;
  display: inline-flex;
  align-items: center;
  max-width: 100%;
  padding: 1px 6px 1px 25px;
  margin: 0 1px;
  border: 1px solid color-mix(in srgb, var(--hc-accent) 26%, transparent);
  border-radius: 6px;
  background: color-mix(in srgb, var(--hc-accent) 11%, transparent);
  color: color-mix(in srgb, var(--hc-accent) 62%, var(--hc-text));
  font-size: 0.93em;
  font-weight: 500;
  line-height: 1.5;
  vertical-align: baseline;
  white-space: nowrap;
  user-select: none;
  cursor: default;
}

.mention-pill[data-kind="doc"] {
  padding-left: 23px;
}

.mention-pill .pill-icon {
  position: absolute;
  top: 50%;
  left: 6px;
  width: 12px;
  height: 12px;
  transform: translateY(-50%);
  opacity: 0.8;
}

.mention-pill .pill-avatar {
  position: absolute;
  top: 50%;
  left: 5px;
  display: inline-grid;
  place-items: center;
  width: 15px;
  height: 15px;
  border-radius: 4px;
  transform: translateY(-50%);
  background: color-mix(in srgb, var(--pill-tint, var(--hc-accent)) 18%, transparent);
  color: color-mix(in srgb, var(--pill-tint, var(--hc-accent)) 58%, var(--hc-text));
  font-size: 7.5px;
  font-weight: 700;
  line-height: 1;
}

:host([mode="channel"]) .mention-pill[data-kind="doc"] {
  border-color: color-mix(in srgb, #0ea5e9 24%, transparent);
  background: color-mix(in srgb, #0ea5e9 8%, transparent);
  color: color-mix(in srgb, #0ea5e9 68%, var(--hc-text));
  text-decoration: underline;
  text-decoration-color: color-mix(in srgb, #0ea5e9 32%, transparent);
  text-underline-offset: 2px;
}

/* ------------------------------------------------------------- file pills */

.file-pill {
  position: relative;
  display: inline-flex;
  align-items: center;
  max-width: 260px;
  padding: 1px 6px 1px 24px;
  margin: 0 1px;
  border: 1px solid var(--hc-border);
  border-radius: 6px;
  background: color-mix(in srgb, var(--hc-text) 5%, transparent);
  color: var(--hc-text);
  font-size: 1em;
  font-weight: 500;
  line-height: 1.3;
  vertical-align: baseline;
  white-space: nowrap;
  user-select: none;
  cursor: default;
}

.file-pill-icon {
  position: absolute;
  top: 50%;
  left: 6px;
  display: grid;
  place-items: center;
  width: 12px;
  height: 12px;
  transform: translateY(-50%);
  color: var(--hc-muted);
}

.file-pill-icon .icon {
  width: 12px;
  height: 12px;
}

.file-name-head {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.file-name-tail {
  flex: none;
  white-space: nowrap;
}

.file-pill-name {
  display: flex;
  min-width: 0;
  overflow: hidden;
}

.file-pill[data-status="error"] {
  border-color: rgba(251, 113, 133, 0.38);
  background: color-mix(in srgb, var(--hc-danger) 8%, transparent);
  color: color-mix(in srgb, var(--hc-danger) 74%, var(--hc-text));
}

.file-pill[data-status="error"] .file-pill-icon {
  color: var(--hc-danger);
}

.file-pill-spinner {
  width: 10px;
  height: 10px;
  border: 1.5px solid color-mix(in srgb, var(--hc-accent) 24%, transparent);
  border-top-color: var(--hc-accent);
  border-radius: 50%;
  animation: spin 750ms linear infinite;
}

.file-pill-thumb {
  display: block;
  width: 12px;
  height: 12px;
  border-radius: 3px;
  object-fit: cover;
}

.mention-menu {
  position: absolute;
  z-index: 30;
  width: 340px;
  max-height: 320px;
  overflow-y: auto;
  padding: 6px;
  border: 1px solid var(--hc-border);
  border-radius: 14px;
  background: var(--hc-bg);
  box-shadow:
    0 2px 6px color-mix(in srgb, #000 6%, transparent),
    0 20px 48px -20px color-mix(in srgb, #000 28%, transparent);
  animation: menu-in 130ms cubic-bezier(0.2, 0.7, 0.2, 1);
  transform-origin: bottom left;
}

.mention-menu[data-flipped="true"] {
  transform-origin: top left;
}

.mm-group + .mm-group {
  margin-top: 4px;
  padding-top: 4px;
  border-top: 1px solid var(--hc-border);
}

.mm-label {
  padding: 6px 9px 4px;
  color: var(--hc-faint);
  font-size: 10px;
  font-weight: 600;
  letter-spacing: 0.07em;
  text-transform: uppercase;
}

.mm-item {
  display: flex;
  align-items: center;
  gap: 9px;
  padding: 7px 9px;
  border-radius: 9px;
  cursor: pointer;
  transition: background-color 100ms ease;
}

.mm-item:hover {
  background: color-mix(in srgb, var(--hc-text) 4%, transparent);
}

.mm-item.is-selected {
  background: color-mix(in srgb, var(--hc-text) 8%, transparent);
}

.mm-avatar,
.mm-doc {
  display: grid;
  place-items: center;
  width: 26px;
  height: 26px;
  flex: none;
  border-radius: 7px;
  font-size: 9.5px;
  font-weight: 650;
}

.mm-avatar {
  background: color-mix(in srgb, var(--mm-tint, var(--hc-accent)) 16%, transparent);
  color: color-mix(in srgb, var(--mm-tint, var(--hc-accent)) 48%, var(--hc-text));
}

.mm-doc {
  background: color-mix(in srgb, var(--mm-tint, var(--hc-accent)) 12%, transparent);
  color: color-mix(in srgb, var(--mm-tint, var(--hc-accent)) 52%, var(--hc-text));
}

.mm-doc .mm-doc-icon {
  width: 13px;
  height: 13px;
}

.mm-copy {
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
}

.mm-name {
  color: var(--hc-text);
  font-size: 13px;
  font-weight: 500;
  line-height: 1.3;
}

.mm-file-name {
  display: flex;
  min-width: 0;
  overflow: hidden;
}

.mm-meta {
  color: var(--hc-faint);
  font-size: 11px;
  line-height: 1.3;
}

.mm-item.is-selected .mm-meta {
  color: var(--hc-muted);
}

.mm-empty {
  padding: 16px 10px;
  color: var(--hc-faint);
  font-size: 11.5px;
  text-align: center;
}

/* ------------------------------------------------------------- drag & drop */

.drop-veil {
  position: absolute;
  inset: 0;
  z-index: 5;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 4px;
  border: 1px dashed color-mix(in srgb, var(--hc-accent) 55%, transparent);
  border-radius: var(--hc-radius);
  background: color-mix(in srgb, var(--hc-bg) 82%, transparent);
  color: var(--hc-accent);
  font-size: 11.5px;
  font-weight: 500;
  pointer-events: none;
}

.drop-veil .icon {
  width: 16px;
  height: 16px;
}

/* ------------------------------------------------------------- attachments */

.attachments {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  padding: 0 2px;
  max-height: 168px;
  overflow-y: auto;
}

.attachment {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 0;
  width: fit-content;
  min-width: 0;
  max-width: min(360px, 100%);
  padding: 5px 6px;
  overflow: hidden;
  border: 1px solid var(--hc-border);
  border-radius: 9px;
  background:
    linear-gradient(
      90deg,
      color-mix(in srgb, var(--hc-text) 7%, transparent) 0%,
      color-mix(in srgb, var(--hc-text) 7%, transparent) var(--att-progress, 0%),
      transparent var(--att-progress, 0%),
      transparent 100%
    ),
    color-mix(in srgb, var(--hc-text) 3.5%, transparent);
  animation: attach-in 160ms ease;
}

.attachment[data-status="error"] {
  border-color: rgba(251, 113, 133, 0.28);
  background: rgba(251, 113, 133, 0.055);
}

.att-main {
  display: flex;
  align-items: center;
  gap: 7px;
  width: 100%;
  min-width: 0;
}

.att-thumb {
  display: grid;
  place-items: center;
  width: 26px;
  height: 26px;
  flex: none;
  overflow: hidden;
  border-radius: 6px;
  background: color-mix(in srgb, var(--hc-text) 5%, transparent);
  color: var(--hc-faint);
}

.att-thumb[data-kind="image"] {
  background: color-mix(in srgb, var(--hc-accent) 10%, transparent);
  color: var(--hc-accent);
}

.att-thumb .icon {
  width: 13px;
  height: 13px;
}

.att-thumb img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}

.attachment[data-status="error"] .att-thumb {
  background: rgba(251, 113, 133, 0.1);
  color: var(--hc-danger);
}

.att-copy {
  min-width: 0;
  flex: 1;
}

.att-name {
  display: flex;
  min-width: 0;
  overflow: hidden;
  color: var(--hc-text);
  font-size: 11.5px;
  font-weight: 500;
  line-height: 1.3;
}

.att-meta {
  display: flex;
  align-items: center;
  gap: 3px;
  min-width: 0;
  margin-top: 0;
  color: var(--hc-muted);
  font-size: 9.5px;
  line-height: 1.3;
}

.att-meta-text {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.att-meta-icon {
  width: 9px;
  height: 9px;
  flex: none;
}

.attachment[data-status="error"] .att-meta {
  color: color-mix(in srgb, var(--hc-danger) 74%, var(--hc-text));
}

.att-remove {
  display: grid;
  place-items: center;
  width: 18px;
  height: 18px;
  flex: none;
  padding: 0;
  border: 0;
  border-radius: 5px;
  background: transparent;
  color: var(--hc-faint);
  cursor: pointer;
  opacity: 0;
  transition: opacity 120ms ease, background-color 120ms ease, color 120ms ease;
}

.att-remove .icon {
  width: 10px;
  height: 10px;
}

.attachment:hover .att-remove,
.attachment[data-status="error"] .att-remove,
.attachment:focus-within .att-remove {
  opacity: 1;
}

.att-remove:hover {
  background: color-mix(in srgb, var(--hc-text) 7%, transparent);
  color: var(--hc-text);
}

.att-retry {
  flex: none;
  padding: 0;
  border: 0;
  background: none;
  color: var(--hc-danger);
  font-size: 10px;
  font-weight: 600;
  line-height: 1.3;
  text-decoration: underline;
  text-underline-offset: 2px;
  cursor: pointer;
}

/* ------------------------------------------------------------------ footer */

.footer {
  display: flex;
  align-items: center;
  gap: 10px;
  min-height: 42px;
  padding: 5px 10px 9px 12px;
}

:host([compact]) .editor-wrap {
  padding: 8px 12px 4px;
}

:host([compact]) .editor {
  min-height: 20px;
}

:host([compact]) .placeholder {
  top: 9px;
  left: 12px;
  right: 12px;
}

:host([compact]) .footer {
  min-height: 32px;
  padding: 2px 6px 6px 8px;
  gap: 8px;
}

:host([compact]) .send,
:host([compact]) .stop {
  width: 30px;
  height: 30px;
}

/* Outside comments the composer is a pill: one line, growing with its text. */
:host(:not([compact])) .composer {
  display: flex;
  align-items: flex-end;
  gap: 2px;
  padding: 0 8px;
  border-radius: 26px;
}

:host(:not([compact])) .drop-veil {
  border-radius: 26px;
}

:host(:not([compact])) .editor-wrap {
  flex: 1;
  min-width: 0;
  padding: 12px 6px;
}

:host(:not([compact])) .placeholder {
  top: 12px;
  left: 6px;
  right: 6px;
}

:host(:not([compact])) .footer {
  display: contents;
}

:host(:not([compact])) .attach {
  order: -1;
}

:host(:not([compact])) :is(.attach, .dictate) {
  width: 34px;
  height: 34px;
}

:host(:not([compact])) :is(.attach, .dictate, .send, .stop) {
  margin: 8px 0;
  border-radius: 50%;
}

:host(:not([compact])) .status {
  flex: none;
  align-self: center;
  max-width: 40%;
  padding: 0 6px;
}

:host(:not([compact])) .composer:focus-within {
  border-color: color-mix(in srgb, var(--hc-accent) 75%, var(--hc-border));
  box-shadow:
    0 0 0 1px color-mix(in srgb, var(--hc-accent) 30%, transparent),
    0 0 28px -4px color-mix(in srgb, var(--hc-accent) 38%, transparent);
}

.attach {
  display: grid;
  place-items: center;
  width: 30px;
  height: 30px;
  flex: none;
  padding: 0;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--hc-muted);
  cursor: pointer;
  transition: background-color 120ms ease, color 120ms ease;
}

.attach:hover {
  background: color-mix(in srgb, var(--hc-text) 6%, transparent);
  color: var(--hc-text);
}

.attach.has-files {
  color: var(--hc-accent);
}

.attach .icon {
  width: 15px;
  height: 15px;
}

.dictate {
  display: grid;
  place-items: center;
  width: 30px;
  height: 30px;
  flex: none;
  padding: 0;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--hc-muted);
  cursor: pointer;
  transition: background-color 120ms ease, color 120ms ease;
}

.dictate:hover {
  background: color-mix(in srgb, var(--hc-text) 6%, transparent);
  color: var(--hc-text);
}

.dictate .icon {
  width: 15px;
  height: 15px;
}

.dictate.is-recording {
  color: var(--hc-danger);
  background: color-mix(in srgb, var(--hc-danger) 10%, transparent);
  animation: dictate-pulse 1.4s ease-in-out infinite;
}

.dictate.is-transcribing {
  color: var(--hc-accent);
}

.status {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: 1;
  min-width: 0;
  color: var(--hc-muted);
  font-size: 11px;
  line-height: 1.4;
}

.status-icon {
  display: inline-grid;
  place-items: center;
  width: 14px;
  height: 14px;
  flex: none;
  color: var(--hc-faint);
}

.status-icon .icon {
  width: 13px;
  height: 13px;
}

.status-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.status-text b,
.status-text strong {
  color: var(--hc-text);
  font-weight: 550;
}

.status-time {
  flex: none;
  color: var(--hc-faint);
  font-size: 10px;
  font-variant-numeric: tabular-nums;
}

.status-queued {
  flex: none;
  color: color-mix(in srgb, var(--hc-accent) 82%, white);
  font-size: 10px;
}

.spinner {
  width: 11px;
  height: 11px;
  border: 1.5px solid color-mix(in srgb, var(--hc-accent) 24%, transparent);
  border-top-color: var(--hc-accent);
  border-radius: 50%;
  animation: spin 750ms linear infinite;
}

.ellipsis {
  display: inline-flex;
  gap: 1px;
  margin-left: 1px;
}

.ellipsis i {
  font-style: normal;
  animation: dot 1.15s infinite;
}

.ellipsis i:nth-child(2) {
  animation-delay: 0.14s;
}

.ellipsis i:nth-child(3) {
  animation-delay: 0.28s;
}

.footer-right {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-left: auto;
  flex: none;
}

.send {
  display: grid;
  place-items: center;
  width: 34px;
  height: 34px;
  padding: 0;
  border: 0;
  border-radius: 9px;
  background: var(--hc-accent);
  color: var(--hc-accent-ink);
  box-shadow: none;
  cursor: pointer;
  transition: background-color 120ms ease, opacity 120ms ease;
}

.send .icon {
  width: 17px;
  height: 17px;
  stroke-width: 2;
}

.send:hover:not(:disabled) {
  background: color-mix(in srgb, var(--hc-accent) 86%, var(--hc-text));
}

.send:active:not(:disabled) {
  opacity: 0.78;
}

.send:disabled {
  background: color-mix(in srgb, var(--hc-text) 7%, transparent);
  color: var(--hc-faint);
  box-shadow: none;
  cursor: default;
  opacity: 1;
}

.send.can-queue {
  position: relative;
}

.stop {
  display: grid;
  place-items: center;
  width: 34px;
  height: 34px;
  padding: 0;
  border: 0;
  border-radius: 9px;
  background: var(--hc-text);
  color: var(--hc-bg);
  cursor: pointer;
  animation: stop-in 160ms ease;
  transition: background-color 130ms ease;
}

.stop .icon {
  width: 17px;
  height: 17px;
  fill: currentColor;
}

.stop:hover {
  background: color-mix(in srgb, var(--hc-text) 84%, var(--hc-bg));
}

.file-input {
  display: none;
}

/* ------------------------------------------------------------------- queue */

.queue {
  padding: 8px 10px;
  border: 1px dashed color-mix(in srgb, var(--hc-accent) 24%, transparent);
  border-radius: 14px;
  background: color-mix(in srgb, var(--hc-accent) 4.5%, transparent);
  animation: queue-in 200ms ease;
}

.queue-head {
  display: flex;
  align-items: baseline;
  gap: 7px;
  padding: 1px 2px 6px;
  min-width: 0;
}

.queue-glyph {
  display: inline-grid;
  place-items: center;
  align-self: center;
  color: var(--hc-accent);
}

.queue-glyph .icon {
  width: 12px;
  height: 12px;
}

.queue-title {
  color: var(--hc-text);
  font-size: 11.5px;
  font-weight: 550;
  white-space: nowrap;
}

.queue-sub {
  overflow: hidden;
  color: var(--hc-faint);
  font-size: 10.5px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.queue-clear {
  margin-left: auto;
  padding: 2px 4px;
  border: 0;
  border-radius: 4px;
  background: none;
  color: var(--hc-faint);
  font-size: 10px;
  cursor: pointer;
}

.queue-clear:hover {
  background: color-mix(in srgb, var(--hc-text) 5%, transparent);
  color: var(--hc-muted);
}

.queue-list {
  display: flex;
  flex-direction: column;
  gap: 3px;
  max-height: 126px;
  overflow-y: auto;
}

.queue-item {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 5px 7px;
  border: 1px solid transparent;
  border-radius: 8px;
  background: color-mix(in srgb, var(--hc-text) 3%, transparent);
}

.queue-item:hover {
  border-color: var(--hc-border);
}

.queue-num {
  display: grid;
  place-items: center;
  width: 16px;
  height: 16px;
  flex: none;
  border-radius: 4px;
  background: color-mix(in srgb, var(--hc-text) 6%, transparent);
  color: var(--hc-faint);
  font-size: 8.5px;
  font-variant-numeric: tabular-nums;
}

.queue-text {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  color: var(--hc-muted);
  font-size: 11px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.queue-files {
  flex: none;
  color: var(--hc-faint);
  font-size: 9.5px;
}

.queue-remove {
  display: grid;
  place-items: center;
  width: 19px;
  height: 19px;
  flex: none;
  padding: 0;
  border: 0;
  border-radius: 4px;
  background: transparent;
  color: var(--hc-faint);
  cursor: pointer;
}

.queue-remove .icon {
  width: 11px;
  height: 11px;
}

.queue-remove:hover {
  background: color-mix(in srgb, var(--hc-text) 6%, transparent);
  color: var(--hc-text);
}

/* ---------------------------------------------------------------- readonly */

.readonly {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 15px 17px;
  border: 1px solid var(--hc-border);
  border-radius: var(--hc-radius);
  background: color-mix(in srgb, var(--hc-text) 2.5%, transparent);
}

.readonly-icon {
  display: grid;
  place-items: center;
  width: 34px;
  height: 34px;
  flex: none;
  border-radius: 10px;
  background: color-mix(in srgb, var(--hc-text) 5%, transparent);
  color: var(--hc-faint);
}

.readonly-icon .icon {
  width: 15px;
  height: 15px;
}

.readonly-title {
  color: var(--hc-text);
  font-size: 12.5px;
  font-weight: 550;
}

.readonly-text {
  margin-top: 2px;
  color: var(--hc-faint);
  font-size: 11.5px;
  line-height: 1.45;
}

/* --------------------------------------------------------------- animation */

@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}

@keyframes dot {
  0%,
  60%,
  100% {
    opacity: 0.25;
  }
  30% {
    opacity: 1;
  }
}

@keyframes menu-in {
  from {
    opacity: 0;
    transform: translateY(4px) scale(0.985);
  }
}

@keyframes attach-in {
  from {
    opacity: 0;
    transform: translateY(3px);
  }
}

@keyframes queue-in {
  from {
    opacity: 0;
    transform: translateY(6px);
  }
}

@keyframes stop-in {
  from {
    opacity: 0;
    transform: scale(0.86);
  }
}

@keyframes dictate-pulse {
  0%,
  100% {
    box-shadow: 0 0 0 0 color-mix(in srgb, var(--hc-danger) 28%, transparent);
  }
  50% {
    box-shadow: 0 0 0 4px color-mix(in srgb, var(--hc-danger) 0%, transparent);
  }
}

@media (max-width: 560px) {
  .attachment {
    width: 100%;
  }

  .queue-sub {
    display: none;
  }

  .status {
    font-size: 10.5px;
  }

  /* 16px keeps iOS from zooming the page when the editor gets focus. */
  .editor,
  .placeholder {
    font-size: 16px;
  }
}

@media (pointer: coarse) {
  .editor,
  .placeholder {
    font-size: 16px;
  }

  /* An empty, unfocused composer on a touch screen is a single-line pill; the footer
     (attach, send) appears once it is focused or has something to send. */
  :host([data-idle]:not([expanded])) .footer {
    display: none;
  }

  :host([data-idle]:not([expanded])) .composer {
    display: grid;
    align-content: center;
    min-height: var(--hc-idle-height, 0);
    border-radius: 999px;
  }

  :host([data-idle]:not([expanded])) .editor-wrap {
    padding: 10px 16px;
  }

  :host([data-idle]:not([expanded])) .placeholder {
    top: 10px;
    left: 16px;
    right: 16px;
  }

  .attach,
  .dictate,
  :host(:not([compact])) :is(.attach, .dictate, .stop) {
    width: 40px;
    height: 40px;
  }

  :host(:not([compact])) :is(.attach, .dictate, .send, .stop) {
    margin: 5px 0;
  }

  .attach .icon,
  .dictate .icon {
    width: 18px;
    height: 18px;
  }

  .send {
    width: 40px;
    height: 40px;
    border-radius: 11px;
  }

  .send .icon {
    width: 19px;
    height: 19px;
  }

  .attach:hover,
  .dictate:hover {
    background: transparent;
  }

  /* Touch has no hover: keep remove controls visible and large enough. */
  .att-remove,
  .queue-remove {
    width: 28px;
    height: 28px;
    opacity: 1;
  }

  .att-remove .icon,
  .queue-remove .icon {
    width: 13px;
    height: 13px;
  }

  .queue-clear {
    padding: 6px 8px;
  }
}

@media (prefers-reduced-motion: reduce) {
  *,
  *::before,
  *::after {
    animation-duration: 0.001ms !important;
    animation-iteration-count: 1 !important;
    transition-duration: 0.001ms !important;
  }
}
`;
