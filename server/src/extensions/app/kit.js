/**
 * The UI kit of sandboxed apps: custom elements that carry their own styles in a shadow root.
 * They inherit Vektor's design tokens from the document, so they follow its theme.
 */
import { html, nothing, render } from "lit-html";

function icon(path) {
  return `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16' fill='none' stroke='%23888' stroke-width='1.6' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='${path}'/%3E%3C/svg%3E")`;
}

const DOWN_ARROW = icon("m4 6 4 4 4-4");
const CHECK = icon("m3.5 8.5 3 3 6-7");
const MAGNIFIER = icon("M7 11.5a4.5 4.5 0 1 0 0-9 4.5 4.5 0 0 0 0 9m3.3-1.2 3.2 3.2");

const SELECT_KEYS = ["ArrowDown", "ArrowUp", "Home", "End", "Enter", " "];

/** Never shown: it knows the browser's own words, in the user's language, for a missing choice. */
const REQUIRED_SELECT = document.createElement("select");
REQUIRED_SELECT.required = true;

function sheet(css) {
  const styles = new CSSStyleSheet();
  styles.replaceSync(css);
  return styles;
}

const RESET = sheet(`
  :host { box-sizing: border-box; display: block; }
  :host([hidden]) { display: none; }
  *, ::before, ::after { box-sizing: border-box; }
  h1, h2, h3, p { margin: 0; font: inherit; }
  :focus-visible { outline: 2px solid var(--color-accent); outline-offset: 1px; }
`);

/** Colours for `tone="…"`, as variables the element's own styles use. */
const TONES = ["accent", "success", "warning", "danger", "info"]
  .map(
    (tone) => `:host([tone="${tone}"]) {
      --tone-line: var(--color-${tone}-line);
      --tone-soft: var(--color-${tone}-soft);
      --tone-text: var(--color-${tone}-text);
    }`,
  )
  .join("");

/** `attributes` are reflected as properties; `properties` hold anything else. Both render again. */
class KitElement extends HTMLElement {
  static attributes = {};
  static properties = [];
  static styles = "";
  static shadow = { mode: "open" };

  static get observedAttributes() {
    return Object.keys(KitElement.attributes);
  }

  constructor() {
    super();
    this.root = this.attachShadow(this.constructor.shadow);
    this.root.adoptedStyleSheets = [RESET, this.constructor.sheet];
    this.updateQueued = false;
  }

  connectedCallback() {
    this.renderNow();
  }

  attributeChangedCallback() {
    this.update();
  }

  update() {
    if (!this.isConnected || this.updateQueued) return;
    this.updateQueued = true;
    queueMicrotask(() => {
      this.updateQueued = false;
      this.renderNow();
    });
  }

  renderNow() {
    render(this.template(), this.root, { host: this });
    this.rendered();
  }

  template() {
    return html`<slot></slot>`;
  }

  rendered() {}
}

function register(tag, type) {
  for (const [name, kind] of Object.entries(type.attributes)) {
    Object.defineProperty(type.prototype, name, {
      get() {
        return kind === Boolean
          ? this.hasAttribute(name)
          : (this.getAttribute(name) ?? "");
      },
      set(value) {
        if (kind === Boolean) this.toggleAttribute(name, Boolean(value));
        else if (value === null || value === undefined) this.removeAttribute(name);
        else this.setAttribute(name, value);
      },
    });
  }
  for (const name of type.properties) {
    const values = new WeakMap();
    Object.defineProperty(type.prototype, name, {
      get() {
        return values.get(this);
      },
      set(value) {
        values.set(this, value);
        this.update();
      },
    });
  }
  type.sheet = sheet(type.styles);
  customElements.define(tag, type);
}

/* Layout */

class Page extends KitElement {
  static attributes = { heading: String, description: String, wide: Boolean };
  static styles = `
    /* Filling its frame, the page keeps the header in place and scrolls the body below it. */
    :host { --inset: max(var(--page-padding, 0px), (100% - 72rem) / 2); display: flex; flex-direction: column; height: var(--page-height, auto); }
    :host([wide]) { --inset: var(--page-padding, 0px); }
    header { padding: var(--page-padding, 0px) var(--inset) 0; }
    header { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; column-gap: 1.5rem; }
    .title { display: flex; flex-wrap: wrap; align-items: baseline; column-gap: 0.625rem; }
    /* The space below belongs to the content, so an empty header takes none. */
    h1, p, ::slotted([slot="actions"]) { margin-bottom: 0.75rem; }
    h1 { font-size: 1.125rem; font-weight: 600; line-height: 1.75rem; letter-spacing: -0.01em; }
    h1.shown-by-host { position: absolute; width: 1px; height: 1px; margin: 0; overflow: hidden; clip-path: inset(50%); }
    p { color: var(--color-ink-subtle); }
    .actions { display: flex; flex-wrap: wrap; align-items: center; column-gap: 0.5rem; }
    .body { display: flex; flex: 1; flex-direction: column; gap: 1rem; min-height: 0; padding: 0 var(--inset) var(--page-end, 0px); overflow-y: auto; }
    .body ::slotted(*) { flex-shrink: 0; }
    .body ::slotted(v-board) { flex: 1 1 0%; min-height: 20rem; }
  `;
  template() {
    return html`
      <header>
        <div class="title">
          <h1 class=${this.heading === document.title ? "shown-by-host" : ""}>${this.heading}</h1>
          ${this.description ? html`<p>${this.description}</p>` : nothing}
        </div>
        <div class="actions"><slot name="actions"></slot></div>
      </header>
      <div class="body"><slot></slot></div>
    `;
  }
}

/** `gap="4"` and so on, in the steps of `--spacing-…`. */
const GAPS = [0, 1, 2, 3, 4, 5, 6, 8, 10, 12]
  .map((step) => `:host([gap="${step}"]) { gap: ${step / 4}rem; }`)
  .join("");

class Stack extends KitElement {
  static styles = `:host { display: flex; flex-direction: column; gap: 1rem; } ${GAPS}`;
}

class Row extends KitElement {
  static styles = `
    :host { display: flex; flex-wrap: wrap; align-items: center; gap: 0.75rem; }
    :host([spread]) { justify-content: space-between; }
    /* Browsers read "align" as the old HTML attribute, which aligns the text as well. */
    :host([align]) { text-align: start; }
    :host([align="end"]) { align-items: flex-end; }
    ::slotted([grow]) { flex: 1 1 12rem; min-width: 0; }
    /* Labels stay in line when a message below one of the fields makes it taller. */
    :host(:not([align])) ::slotted(:is(v-input, v-textarea, v-select)[label]) { align-self: flex-start; }
    /* As high as the controls beside them, so they line up however the row is aligned. */
    ::slotted(:is(v-checkbox, v-switch)) { display: grid; align-content: center; min-height: 2rem; }
    @media (pointer: coarse) { ::slotted(:is(v-checkbox, v-switch)) { min-height: 2.75rem; } }
    ${GAPS}
  `;
}

class Grid extends KitElement {
  static attributes = { column: String };
  static styles = `
    :host { gap: 0.75rem; }
    div { display: grid; gap: inherit; grid-template-columns: repeat(auto-fit, minmax(min(100%, var(--column)), 1fr)); }
    ::slotted([wide]) { grid-column: 1 / -1; }
    ${GAPS}
  `;
  template() {
    return html`<div style="--column: ${this.column || "15rem"}"><slot></slot></div>`;
  }
}

/** The buttons that end a form or a dialog. */
class Actions extends KitElement {
  static styles =
    `:host { display: flex; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: 0.5rem; margin-top: 0.5rem; }`;
}

class Board extends KitElement {
  static styles = `
    :host { display: grid; grid-auto-columns: minmax(15rem, 1fr); grid-auto-flow: column; grid-template-rows: minmax(0, 1fr); gap: 0.75rem; overflow-x: auto; }
  `;
}

class Column extends KitElement {
  static attributes = { heading: String, count: String };
  static styles = `
    :host { display: flex; flex-direction: column; min-height: 8rem; border-radius: var(--radius-card); background: var(--color-surface-sunken); }
    header { display: flex; justify-content: space-between; padding: 0.75rem 0.875rem 0.5rem; font-weight: 600; }
    div { display: flex; flex: 1; flex-direction: column; gap: 0.5rem; min-height: 0; padding: 0 0.625rem 0.625rem; overflow-y: auto; }
    ::slotted(*) { flex-shrink: 0; }
    span { color: var(--color-ink-subtle); font-weight: 400; font-variant-numeric: tabular-nums; }
  `;
  template() {
    return html`<header>${this.heading}<span>${this.count}</span></header><div><slot></slot></div>`;
  }
}

/* Content */

class Heading extends KitElement {
  static styles = `
    :host { font-size: 1rem; font-weight: 600; line-height: 1.4; }
    :host([size="small"]) { font-size: 0.875rem; }
  `;
  template() {
    return html`<h2><slot></slot></h2>`;
  }
}

class Text extends KitElement {
  static styles = `
    :host { color: var(--tone-text, inherit); }
    :host([muted]) { color: var(--color-ink-subtle); }
    :host([small]) { font-size: 0.75rem; line-height: 1.0625rem; }
    :host([strong]) { font-weight: 600; }
    :host([number]) { font-variant-numeric: tabular-nums; }
    ${TONES}
  `;
}

/** Makes the whole element a button for the mouse, the keyboard and assistive technology. */
function syncClickable(element) {
  if (element.clickable) {
    element.tabIndex = 0;
    element.setAttribute("role", "button");
    element.onkeydown = (event) => {
      if (event.target !== element || (event.key !== "Enter" && event.key !== " "))
        return;
      event.preventDefault();
      element.click();
    };
  } else {
    element.removeAttribute("tabindex");
    element.removeAttribute("role");
    element.onkeydown = null;
  }
}

const CLICKABLE = `
  :host([clickable]) { cursor: pointer; transition: background-color 120ms, border-color 120ms; }
  :host([clickable]:hover) { border-color: var(--color-line-strong); background-color: var(--color-surface-hover); }
  :host(:focus-visible) { outline: 2px solid var(--color-accent); outline-offset: 1px; }
`;

class Card extends KitElement {
  static attributes = { heading: String, clickable: Boolean };
  static styles = `
    :host { padding: 1rem; border: 1px solid var(--color-line); border-radius: var(--radius-card); background: var(--color-surface-elevated); box-shadow: var(--shadow-e1); }
    header { display: flex; align-items: center; justify-content: space-between; gap: 0.75rem; }
    h2 { font-size: 0.875rem; font-weight: 600; line-height: 1.3125rem; }
    .body { display: flex; flex-direction: column; gap: 0.5rem; }
    header + .body { margin-top: 0.5rem; }
    ${CLICKABLE}
  `;
  template() {
    return html`
      ${
        this.heading
          ? html`<header><h2>${this.heading}</h2><slot name="actions"></slot></header>`
          : nothing
      }<div class="body"><slot></slot></div>
    `;
  }
  rendered() {
    syncClickable(this);
  }
}

class List extends KitElement {
  static styles = `
    :host { overflow: hidden; border: 1px solid var(--color-line); border-radius: var(--radius-card); background: var(--color-surface-elevated); }
    ::slotted(:not(:first-child)) { border-top: 1px solid var(--color-line); }
  `;
}

class Item extends KitElement {
  static attributes = { heading: String, description: String, clickable: Boolean };
  static styles = `
    :host { display: flex; align-items: center; gap: 0.75rem; padding: 0.625rem 0.875rem; }
    .text { flex: 1; min-width: 0; }
    h3 { font-weight: 500; overflow-wrap: anywhere; }
    p { color: var(--color-ink-subtle); font-size: 0.75rem; line-height: 1.0625rem; }
    ${CLICKABLE}
    :host(:focus-visible) { outline-offset: -2px; }
  `;
  template() {
    return html`
      <slot name="start"></slot>
      <div class="text">
        <h3>${this.heading}</h3>
        ${this.description ? html`<p>${this.description}</p>` : nothing}
        <slot></slot>
      </div>
      <slot name="end"></slot>
    `;
  }
  rendered() {
    syncClickable(this);
  }
}

class Stat extends KitElement {
  static attributes = { label: String, value: String, hint: String };
  static styles = `
    :host { padding: 0.875rem 1rem; border: 1px solid var(--color-line); border-radius: var(--radius-card); background: var(--color-surface-elevated); box-shadow: var(--shadow-e1); }
    p { color: var(--color-ink-subtle); font-size: 0.75rem; line-height: 1.0625rem; }
    strong { display: block; margin-block: 0.125rem; color: var(--tone-text, inherit); font-size: 1.625rem; font-weight: 600; line-height: 1.25; letter-spacing: -0.015em; font-variant-numeric: tabular-nums; }
    ${TONES}
  `;
  template() {
    return html`
      <p>${this.label}</p>
      <strong>${this.value}</strong>
      ${this.hint ? html`<p>${this.hint}</p>` : nothing}
    `;
  }
}

class Badge extends KitElement {
  static styles = `
    :host { display: inline-flex; flex: none; padding: 0.0625rem 0.5rem; border: 1px solid var(--tone-line, var(--color-line)); border-radius: 999px; background: var(--tone-soft, var(--color-surface-sunken)); color: var(--tone-text, var(--color-ink-muted)); font-size: 0.75rem; font-weight: 500; line-height: 1.0625rem; white-space: nowrap; }
    ${TONES}
  `;
}

class Notice extends KitElement {
  static attributes = { heading: String };
  static styles = `
    :host { padding: 0.625rem 0.75rem; border: 1px solid var(--tone-line, var(--color-line)); border-radius: var(--radius-control); background: var(--tone-soft, var(--color-surface-sunken)); color: var(--tone-text, inherit); }
    h2 { font-weight: 600; }
    ${TONES}
  `;
  template() {
    return html`${this.heading ? html`<h2>${this.heading}</h2>` : nothing}<slot></slot>`;
  }
}

class Empty extends KitElement {
  static attributes = { heading: String };
  static styles = `
    :host { display: flex; flex-direction: column; align-items: center; gap: 0.375rem; padding: 3rem 1.5rem; border: 1px dashed var(--color-line-strong); border-radius: var(--radius-card); color: var(--color-ink-subtle); text-align: center; }
    h2 { color: var(--color-ink); font-size: 0.875rem; font-weight: 600; }
    ::slotted([slot="actions"]) { margin-top: 0.75rem; }
  `;
  template() {
    return html`<h2>${this.heading}</h2><slot></slot><slot name="actions"></slot>`;
  }
}

class Progress extends KitElement {
  static attributes = { value: String, max: String, label: String };
  static styles = `
    div { overflow: hidden; height: 0.375rem; border-radius: 999px; background: var(--color-surface-active); }
    span { display: block; height: 100%; border-radius: inherit; background: var(--color-accent); transition: width 180ms; }
  `;
  template() {
    const max = Number(this.max || 1);
    const share = max > 0 ? Math.min(1, Math.max(0, Number(this.value) / max)) : 0;
    return html`
      <div
        role="progressbar"
        aria-label=${this.label || nothing}
        aria-valuemin="0"
        aria-valuemax=${max}
        aria-valuenow=${this.value}
      >
        <span style="width: ${share * 100}%"></span>
      </div>
    `;
  }
}

class Spinner extends KitElement {
  static styles = `
    :host { padding: 2rem; }
    div { width: 1.25rem; height: 1.25rem; margin-inline: auto; border: 2px solid var(--color-line-strong); border-top-color: var(--color-accent); border-radius: 50%; animation: turn 700ms linear infinite; }
    @keyframes turn { to { transform: rotate(1turn); } }
    @media (prefers-reduced-motion: reduce) { div { animation-duration: 3s; } }
  `;
  template() {
    return html`<div role="status" aria-label="Loading"></div>`;
  }
}

/* Controls */

/** Submits a form, or leads to the first field that is not filled in right. */
function submitForm(form) {
  if (form.checkValidity()) form.requestSubmit();
  else form.querySelector(":invalid:not(fieldset)").focus();
}

class Button extends KitElement {
  static formAssociated = true;
  static shadow = { mode: "open", delegatesFocus: true };
  static attributes = { variant: String, type: String, label: String, disabled: Boolean };
  static styles = `
    :host { display: inline-flex; flex: none; }
    :host([disabled]) { pointer-events: none; opacity: 0.5; }
    button { display: inline-flex; flex: 1; align-items: center; justify-content: center; gap: 0.375rem; min-height: 2rem; padding: 0 0.625rem; border: 1px solid var(--color-line); border-radius: var(--radius-control); background: var(--color-surface); box-shadow: var(--shadow-e1); color: var(--color-ink); font: inherit; font-weight: 500; white-space: nowrap; cursor: pointer; transition: background-color 120ms, border-color 120ms; }
    button:hover { border-color: var(--color-line-strong); background: linear-gradient(var(--color-surface-hover) 0 0), var(--color-surface); }
    :host([variant="primary"]) button { border-color: transparent; background: var(--color-accent); color: var(--color-ink-on-accent); }
    :host([variant="primary"]) button:hover { background: var(--color-accent-hover); }
    :host([variant="quiet"]) button { border-color: transparent; background: transparent; box-shadow: none; color: var(--color-ink-muted); }
    :host([variant="quiet"]) button:hover { background: var(--color-surface-hover); color: var(--color-ink); }
    :host([variant="danger"]) button { border-color: var(--color-danger-line); color: var(--color-danger-text); }
    :host([variant="danger"]) button:hover { background: var(--color-danger-soft); }
    @media (pointer: coarse) { button { min-height: 2.75rem; } }
  `;
  constructor() {
    super();
    this.internals = this.attachInternals();
  }
  template() {
    return html`<button
      type="button"
      aria-label=${this.label || nothing}
      ?disabled=${this.disabled}
      @click=${this.press}
    ><slot></slot></button>`;
  }
  press() {
    if (this.type !== "submit") return;
    if (!this.internals.form) throw new Error("A submit button must be inside a form");
    submitForm(this.internals.form);
  }
}

const NOTE_STYLES = `
  .note { margin-top: 0.375rem; color: var(--color-ink-subtle); font-size: 0.75rem; line-height: 1.0625rem; }
  .note.problem { color: var(--color-danger-text); }
  .required::after { color: var(--color-danger-text); content: " *"; }
`;

const FIELD_STYLES = `${NOTE_STYLES}
  label { display: block; margin-bottom: 0.375rem; font-size: 0.75rem; font-weight: 500; line-height: 1.0625rem; }
  .control { width: 100%; min-height: 2rem; padding: 0.3125rem 0.625rem; border: 1px solid var(--color-line-strong); border-radius: var(--radius-control); background-color: var(--color-surface); color: var(--color-ink); font: inherit; outline: none; transition: border-color 150ms, box-shadow 150ms; }
  input.control { text-overflow: ellipsis; }
  .control::placeholder { color: var(--color-ink-subtle); opacity: 1; }
  .control:hover:enabled { border-color: var(--color-ink-disabled); }
  .control:focus { border-color: var(--color-accent); box-shadow: 0 0 0 3px color-mix(in srgb, var(--color-accent) 20%, transparent); }
  .control[aria-invalid="true"], .control[aria-invalid="true"]:hover:enabled { border-color: var(--color-danger); }
  .control[aria-invalid="true"]:focus { box-shadow: 0 0 0 3px color-mix(in srgb, var(--color-danger) 20%, transparent); }
  :host([disabled]) { opacity: 0.6; }
  @media (pointer: coarse) { .control { min-height: 2.75rem; font-size: 1rem; } }
`;

/**
 * A form control with a label. Its `value` is text, taken from the attribute at first. What is
 * wrong with it shows below it once its form was submitted, or without a form once it was edited.
 */
class Field extends KitElement {
  static formAssociated = true;
  static shadow = { mode: "open", delegatesFocus: true };
  static attributes = {
    label: String,
    hint: String,
    error: String,
    name: String,
    placeholder: String,
    required: Boolean,
    disabled: Boolean,
  };
  constructor() {
    super();
    this.internals = this.attachInternals();
    this.current = null;
    this.reported = false;
    this.problem = "";
    this.addEventListener("invalid", (event) => {
      event.preventDefault();
      this.report();
    });
  }
  report() {
    this.reported = true;
    this.update();
  }
  get value() {
    return this.current ?? this.getAttribute("value") ?? "";
  }
  set value(value) {
    this.current = value === null || value === undefined ? "" : String(value);
    this.update();
  }
  get formValue() {
    return this.value;
  }
  formResetCallback() {
    this.current = null;
    this.reported = false;
    this.update();
  }
  rendered() {
    const control = this.root.querySelector(".control");
    this.internals.setFormValue(this.formValue);
    this.validate(control);
    const problem = this.error || (this.reported ? this.internals.validationMessage : "");
    control.setAttribute("aria-invalid", String(problem !== ""));
    if (problem === this.problem) return;
    this.problem = problem;
    this.update();
  }
  validate(control) {
    this.internals.setValidity(control.validity, control.validationMessage, control);
  }
  note() {
    const text = this.problem || this.hint;
    if (!text) return nothing;
    return html`<p id="note" class="note ${this.problem ? "problem" : ""}">${text}</p>`;
  }
  /** The value has to be current before the app's own listener on this element runs. */
  read(event) {
    this.value = event.target.value;
  }
  /** In a form it waits for the submit: a message appearing now would move the button being clicked. */
  changed() {
    if (!this.internals.form) this.report();
    this.dispatchEvent(new Event("change", { bubbles: true }));
  }
  submit(event) {
    if (event.key !== "Enter" || event.isComposing || !this.internals.form) return;
    submitForm(this.internals.form);
  }
  /** Among the actions of a header a label would stand above the row, so it is only read out. */
  get showsLabel() {
    return this.label !== "" && !this.closest('[slot="actions"]');
  }
  template() {
    return html`
      ${this.showsLabel ? html`<label for="control" class=${this.required ? "required" : ""}>${this.label}</label>` : nothing}
      ${this.control()}
      ${this.note()}
    `;
  }
}

class Input extends Field {
  static attributes = {
    ...Field.attributes,
    type: String,
    min: String,
    max: String,
    step: String,
  };
  /* A date is taller than text by itself, which would push its row out of line. */
  static styles = `${FIELD_STYLES}
    input { height: 2rem; }
    input[type="search"] { padding-left: 2rem; appearance: none; background-image: ${MAGNIFIER}; background-position: 0.5rem center; background-repeat: no-repeat; background-size: 1rem; }
    ::-webkit-search-cancel-button { display: none; }
    @media (pointer: coarse) { input { height: 2.75rem; } }
  `;
  control() {
    return html`<input
      id="control"
      class="control"
      type=${this.type || "text"}
      min=${this.min || nothing}
      max=${this.max || nothing}
      step=${this.step || nothing}
      placeholder=${this.placeholder || nothing}
      aria-label=${this.label || this.placeholder || nothing}
      aria-describedby="note"
      ?required=${this.required}
      ?disabled=${this.disabled}
      .value=${this.value}
      @input=${this.read}
      @change=${this.changed}
      @keydown=${this.submit}
    />`;
  }
}

class Textarea extends Field {
  static attributes = { ...Field.attributes, rows: String };
  static styles = `${FIELD_STYLES} textarea { display: block; resize: vertical; }`;
  control() {
    return html`<textarea
      id="control"
      class="control"
      rows=${this.rows || "4"}
      placeholder=${this.placeholder || nothing}
      aria-label=${this.label || this.placeholder || nothing}
      aria-describedby="note"
      ?required=${this.required}
      ?disabled=${this.disabled}
      .value=${this.value}
      @input=${this.read}
      @change=${this.changed}
    ></textarea>`;
  }
}

/**
 * `options` are texts or `{ value, label }`; without a placeholder the first one is chosen.
 * With one, an optional select offers it as the way back to nothing.
 */
class Select extends Field {
  static properties = ["options"];
  static styles = `${FIELD_STYLES}
    :host { min-width: 8rem; }
    /* It is pressed and not typed into, so it looks like a button and not like a text field. */
    button { display: flex; align-items: center; text-align: left; cursor: pointer; }
    button.control { border-color: var(--color-line); background-color: var(--color-surface-sunken); box-shadow: var(--shadow-e1); font-weight: 500; }
    button.control:hover:enabled { border-color: var(--color-line-strong); background-image: linear-gradient(var(--color-surface-hover) 0 0); }
    button::after { flex: none; width: 1rem; height: 1rem; margin-left: 0.5rem; background: ${DOWN_ARROW}; content: ""; }
    .control[aria-expanded="true"] { border-color: var(--color-accent); }
    .value { flex: 1; overflow: hidden; min-height: 1.1875rem; text-overflow: ellipsis; white-space: nowrap; }
    .none { color: var(--color-ink-muted); }
    ul { position: fixed; inset: auto; width: max-content; overflow-y: auto; margin: 0; padding: 0.25rem; border: 1px solid var(--color-line); border-radius: var(--radius-card); background: var(--color-surface-elevated); box-shadow: var(--shadow-e3); color: var(--color-ink-muted); list-style: none; }
    li { display: flex; align-items: center; min-height: 2rem; padding: 0.25rem 0.5rem; border-radius: var(--radius-control); overflow-wrap: anywhere; cursor: pointer; }
    li.active { background: var(--color-surface-hover); color: var(--color-ink); }
    li[aria-selected="true"] { color: var(--color-ink); font-weight: 500; }
    li[aria-selected="true"]::after { flex: none; width: 1rem; height: 1rem; margin-left: auto; background: ${CHECK}; content: ""; }
    @media (pointer: coarse) { li { min-height: 2.75rem; font-size: 1rem; } }
  `;
  constructor() {
    super();
    this.active = -1;
    this.typed = "";
    this.typedAt = 0;
    this.whileOpen = null;
  }
  disconnectedCallback() {
    this.whileOpen?.abort();
    this.whileOpen = null;
  }
  get entries() {
    return (this.options ?? []).map((option) =>
      typeof option === "string"
        ? { value: option, label: option }
        : { value: String(option.value), label: option.label },
    );
  }
  get choices() {
    const clearable = this.placeholder && !this.required && this.value;
    return clearable
      ? [{ value: "", label: this.placeholder }, ...this.entries]
      : this.entries;
  }
  get value() {
    const value = this.current ?? this.getAttribute("value");
    if (value !== null) return value;
    return this.placeholder ? "" : (this.entries[0]?.value ?? "");
  }
  set value(value) {
    super.value = value;
  }
  get list() {
    return this.root.querySelector("ul");
  }
  control() {
    const chosen = this.entries.find(({ value }) => value === this.value);
    const text = chosen?.label ?? this.value;
    return html`<button
        id="control"
        class="control"
        type="button"
        role="combobox"
        popovertarget="list"
        aria-haspopup="listbox"
        aria-controls="list"
        aria-expanded=${this.whileOpen ? "true" : "false"}
        aria-activedescendant=${this.whileOpen && this.active >= 0 ? `option-${this.active}` : nothing}
        aria-describedby="note"
        aria-required=${this.required ? "true" : nothing}
        aria-label=${this.label || this.placeholder || nothing}
        ?disabled=${this.disabled}
        @keydown=${this.press}
        @keyup=${this.release}
      ><span class="value ${text ? "" : "none"}">${text || this.placeholder}</span></button>
      <ul
        id="list"
        popover
        role="listbox"
        aria-label=${this.label || this.placeholder || nothing}
        @beforetoggle=${this.toggled}
      >
        ${this.choices.map(
          ({ value, label }, index) => html`<li
            id="option-${index}"
            role="option"
            class="${index === this.active ? "active" : ""} ${value ? "" : "none"}"
            aria-selected=${value === this.value ? "true" : "false"}
            @pointermove=${() => this.point(index)}
            @click=${() => this.choose(value)}
          >${label}</li>`,
        )}
      </ul>`;
  }
  validate(control) {
    const missing = this.required && !this.value;
    this.internals.setValidity(
      { valueMissing: missing },
      missing ? REQUIRED_SELECT.validationMessage : "",
      control,
    );
  }
  toggled({ newState }) {
    this.whileOpen?.abort();
    this.whileOpen = null;
    if (newState === "open") {
      this.active = this.choices.findIndex(({ value }) => value === this.value);
      this.place();
      this.whileOpen = new AbortController();
      const { signal } = this.whileOpen;
      const close = (event) => {
        if (event.target !== this) this.list.hidePopover();
      };
      addEventListener("scroll", close, { capture: true, signal });
      addEventListener("resize", close, { signal });
    }
    this.update();
  }
  /** Below the control or above it, and growing towards the side with more room. */
  place() {
    const gap = 4;
    const { left, right, top, bottom, width } = this.root
      .querySelector(".control")
      .getBoundingClientRect();
    const below = innerHeight - bottom - gap * 2;
    const above = top - gap * 2;
    const wanted = Math.min(320, this.choices.length * 32 + 10);
    const upwards = below < wanted && above > below;
    const leftwards = left > innerWidth - right;
    Object.assign(this.list.style, {
      left: leftwards ? "auto" : `${left}px`,
      right: leftwards ? `${innerWidth - right}px` : "auto",
      minWidth: `${width}px`,
      maxWidth: `${(leftwards ? right : innerWidth - left) - gap}px`,
      top: upwards ? "auto" : `${bottom + gap}px`,
      bottom: upwards ? `${innerHeight - top + gap}px` : "auto",
      maxHeight: `${Math.min(320, upwards ? above : below)}px`,
    });
  }
  point(index) {
    if (index === this.active) return;
    this.active = index;
    this.update();
  }
  moveTo(index) {
    this.point(index);
    this.root.getElementById(`option-${index}`).scrollIntoView({ block: "nearest" });
  }
  choose(value) {
    const changed = value !== this.value;
    this.list.hidePopover();
    if (!changed) return;
    this.value = value;
    this.dispatchEvent(new Event("input", { bubbles: true }));
    this.changed();
  }
  /** The space key acts when pressed, so letting it go must not click the button as well. */
  release(event) {
    if (event.key === " ") event.preventDefault();
  }
  press(event) {
    const { key } = event;
    const { choices } = this;
    if (key === "Tab" && this.whileOpen) this.list.hidePopover();
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const typing = key.length === 1 && (key !== " " || this.isTyping(event));
    if (!typing && !SELECT_KEYS.includes(key)) return;
    event.preventDefault();
    if (!typing) this.typed = "";
    if (choices.length === 0) return;
    if (!this.whileOpen) {
      this.list.showPopover();
      if (!typing) return;
    }
    const last = choices.length - 1;
    if (typing) this.find(event);
    else if (key === "ArrowDown") this.moveTo(Math.min(last, this.active + 1));
    else if (key === "ArrowUp") this.moveTo(Math.max(0, this.active - 1));
    else if (key === "Home") this.moveTo(0);
    else if (key === "End") this.moveTo(last);
    else if (this.active >= 0) this.choose(choices[this.active].value);
  }
  isTyping(event) {
    return this.typed !== "" && event.timeStamp - this.typedAt < 700;
  }
  find(event) {
    this.typed = (this.isTyping(event) ? this.typed : "") + event.key.toLowerCase();
    this.typedAt = event.timeStamp;
    const index = this.choices.findIndex(({ label }) =>
      String(label).toLowerCase().startsWith(this.typed),
    );
    if (index >= 0) this.moveTo(index);
  }
}

const TOGGLE_STYLES = `${NOTE_STYLES}
  label { display: inline-flex; align-items: center; gap: 0.5rem; cursor: pointer; }
  input { position: relative; flex: none; margin: 0; appearance: none; cursor: inherit; transition: background-color 120ms, border-color 120ms; }
  input::after { position: absolute; content: ""; }
  input:checked { background: var(--color-accent); }
  input:focus-visible { outline-offset: 2px; }
  :host([disabled]) { pointer-events: none; opacity: 0.5; }
`;

/** Its state is `checked`; a form gets `value`, or "on", while it is. */
class Checkbox extends Field {
  static styles = `${TOGGLE_STYLES}
    input { width: 1.125rem; height: 1.125rem; border: 1px solid var(--color-line-strong); border-radius: 0.3125rem; background: var(--color-surface); }
    label:hover input:not(:checked) { border-color: var(--color-ink-disabled); }
    input:checked { border-color: var(--color-accent); }
    input[aria-invalid="true"] { border-color: var(--color-danger); }
    input:checked::after { inset: 0; background: var(--color-ink-on-accent); mask: ${CHECK} center / 0.875rem no-repeat; }
  `;
  static role = nothing;
  get checked() {
    return this.current ?? this.hasAttribute("checked");
  }
  set checked(checked) {
    this.current = Boolean(checked);
    this.update();
  }
  get value() {
    return this.getAttribute("value") ?? "on";
  }
  get formValue() {
    return this.checked ? this.value : null;
  }
  read(event) {
    this.checked = event.target.checked;
  }
  template() {
    return html`
      <label>
        <input
          class="control"
          type="checkbox"
          role=${this.constructor.role}
          aria-describedby="note"
          ?required=${this.required}
          ?disabled=${this.disabled}
          .checked=${this.checked}
          @input=${this.read}
          @change=${this.changed}
        />
        <span class=${this.required ? "required" : ""}>${this.label}<slot></slot></span>
      </label>
      ${this.note()}
    `;
  }
}

class Switch extends Checkbox {
  static role = "switch";
  static styles = `${TOGGLE_STYLES}
    input { width: 2.25rem; height: 1.25rem; border-radius: 999px; background: var(--color-surface-active); }
    input::after { inset: 0.125rem auto auto 0.125rem; width: 1rem; height: 1rem; border-radius: 50%; background: white; box-shadow: var(--shadow-e1); transition: transform 120ms; }
    input:checked::after { transform: translateX(1rem); }
  `;
}

/** `tabs` are texts or `{ value, label, count }`; picking one sets `value` and fires `change`. */
class Tabs extends KitElement {
  static attributes = { value: String, label: String };
  static properties = ["tabs"];
  static styles = `
    nav { display: inline-flex; gap: 0.125rem; max-width: 100%; height: 2rem; padding: 0.1875rem; overflow-x: auto; border: 1px solid var(--color-line); border-radius: var(--radius-control); background: var(--color-surface); vertical-align: top; }
    button { display: inline-flex; flex: none; align-items: center; gap: 0.375rem; padding: 0 0.75rem; border: 0; border-radius: calc(var(--radius-control) - 0.1875rem); background: none; color: var(--color-ink-subtle); font: inherit; font-weight: 500; white-space: nowrap; cursor: pointer; transition: background-color 120ms, color 120ms; }
    button:hover { color: var(--color-ink); }
    button[aria-current] { background: var(--color-surface-active); color: var(--color-ink); }
    button:focus-visible { outline-offset: -2px; }
    span { color: var(--color-ink-subtle); font-weight: 400; font-variant-numeric: tabular-nums; }
    @media (pointer: coarse) { nav { height: 2.75rem; } }
  `;
  template() {
    const tabs = (this.tabs ?? []).map((tab) =>
      typeof tab === "string" ? { value: tab, label: tab } : tab,
    );
    return html`<nav aria-label=${this.label || nothing}>
      ${tabs.map(
        ({ value, label, count }) => html`<button
          type="button"
          aria-current=${value === this.value ? "true" : nothing}
          @click=${() => this.pick(value)}
        >${label}${count === undefined ? nothing : html`<span>${count}</span>`}</button>`,
      )}
    </nav>`;
  }
  pick(value) {
    if (value === this.value) return;
    this.value = value;
    this.dispatchEvent(new Event("change", { bubbles: true }));
  }
}

/**
 * `columns` are `{ key, label, align, render }` and `rows` records or plain objects. With
 * `clickable` a row fires `rowclick`, which carries it as `detail`.
 */
class Table extends KitElement {
  static attributes = { clickable: Boolean };
  static properties = ["columns", "rows"];
  static styles = `
    :host { overflow-x: auto; border: 1px solid var(--color-line); border-radius: var(--radius-card); background: var(--color-surface-elevated); }
    table { width: 100%; border-collapse: collapse; }
    th, td { padding: 0.5rem 0.75rem; text-align: left; }
    th { background: var(--color-surface-sunken); color: var(--color-ink-subtle); font-size: 0.75rem; font-weight: 500; white-space: nowrap; }
    td { border-top: 1px solid var(--color-line); }
    .end { text-align: right; font-variant-numeric: tabular-nums; }
    :host([clickable]) tbody tr { cursor: pointer; }
    :host([clickable]) tbody tr:hover { background: var(--color-surface-hover); }
    tr:focus-visible { outline-offset: -2px; }
    .empty { padding: 2rem 1rem; color: var(--color-ink-subtle); text-align: center; }
  `;
  cell(column, row) {
    if (column.render) return column.render(row);
    return (row.properties ?? row)[column.key];
  }
  open(event, row) {
    if (
      event.type === "keydown" &&
      (event.key !== "Enter" || event.target !== event.currentTarget)
    ) {
      return;
    }
    this.dispatchEvent(new CustomEvent("rowclick", { detail: row }));
  }
  template() {
    const columns = this.columns ?? [];
    const rows = this.rows ?? [];
    return html`
      <table>
        <thead>
          <tr>
            ${columns.map(({ label, align }) => html`<th scope="col" class=${align ?? ""}>${label}</th>`)}
          </tr>
        </thead>
        <tbody>
          ${rows.map(
            (row) => html`<tr
              tabindex=${this.clickable ? "0" : nothing}
              @click=${this.clickable ? (event) => this.open(event, row) : nothing}
              @keydown=${this.clickable ? (event) => this.open(event, row) : nothing}
            >
              ${columns.map((column) => html`<td class=${column.align ?? ""}>${this.cell(column, row)}</td>`)}
            </tr>`,
          )}
        </tbody>
      </table>
      ${rows.length === 0 ? html`<div class="empty"><slot name="empty">Nothing here yet</slot></div>` : nothing}
    `;
  }
}

/** Shown while `open` is set. Closing it, also with Escape, removes `open` and fires `close`. */
class Dialog extends KitElement {
  static attributes = { heading: String, open: Boolean };
  static styles = `
    :host { display: contents; }
    dialog { width: min(28rem, calc(100vw - 2rem)); max-height: calc(100dvh - 2rem); padding: 1.25rem; border: 1px solid var(--color-line); border-radius: var(--radius-panel); background: var(--color-surface-elevated); color: inherit; box-shadow: var(--shadow-e4); }
    dialog::backdrop { background: rgb(0 0 0 / 0.35); }
    h2 { margin-bottom: 1.25rem; font-size: 1.125rem; font-weight: 600; line-height: 1.4; }
  `;
  template() {
    return html`<dialog aria-label=${this.heading} @close=${this.closed}>
      <h2>${this.heading}</h2>
      <slot></slot>
    </dialog>`;
  }
  rendered() {
    const dialog = this.root.querySelector("dialog");
    if (this.open && !dialog.open) dialog.showModal();
    if (!this.open && dialog.open) dialog.close();
  }
  closed() {
    this.open = false;
    this.dispatchEvent(new Event("close"));
  }
}

for (const [tag, type] of Object.entries({
  "v-page": Page,
  "v-stack": Stack,
  "v-row": Row,
  "v-grid": Grid,
  "v-actions": Actions,
  "v-board": Board,
  "v-column": Column,
  "v-heading": Heading,
  "v-text": Text,
  "v-card": Card,
  "v-list": List,
  "v-item": Item,
  "v-stat": Stat,
  "v-badge": Badge,
  "v-notice": Notice,
  "v-empty": Empty,
  "v-progress": Progress,
  "v-spinner": Spinner,
  "v-button": Button,
  "v-input": Input,
  "v-textarea": Textarea,
  "v-select": Select,
  "v-checkbox": Checkbox,
  "v-switch": Switch,
  "v-tabs": Tabs,
  "v-table": Table,
  "v-dialog": Dialog,
})) {
  register(tag, type);
}
