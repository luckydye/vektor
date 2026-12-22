/**
 * The UI kit of sandboxed apps: custom elements that carry their own styles in a shadow root.
 * They inherit Vektor's design tokens from the document, so they follow its theme.
 */
import { html, nothing, render } from "lit-html";

const DOWN_ARROW =
  "url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16' fill='none' stroke='%23888' stroke-width='1.6' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='m4 6 4 4 4-4'/%3E%3C/svg%3E\")";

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
    return Object.keys(this.attributes);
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

const GAPS = `
  :host { gap: 0.75rem; }
  :host([gap="small"]) { gap: 0.375rem; }
  :host([gap="large"]) { gap: 1.25rem; }
`;

class Stack extends KitElement {
  static styles = `:host { display: flex; flex-direction: column; } ${GAPS}`;
}

class Row extends KitElement {
  static styles = `
    :host { display: flex; flex-wrap: wrap; align-items: center; }
    :host([spread]) { justify-content: space-between; }
    :host([align="end"]) { align-items: flex-end; }
    ::slotted([grow]) { flex: 1 1 12rem; min-width: 0; }
    ${GAPS}
  `;
}

class Grid extends KitElement {
  static attributes = { column: String };
  static styles = `
    div { display: grid; gap: 0.75rem; grid-template-columns: repeat(auto-fit, minmax(min(100%, var(--column)), 1fr)); }
  `;
  template() {
    return html`<div style="--column: ${this.column || "15rem"}"><slot></slot></div>`;
  }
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
    this.internals.form.requestSubmit();
  }
}

const FIELD_STYLES = `
  label { display: block; margin-bottom: 0.375rem; font-size: 0.75rem; font-weight: 500; line-height: 1.0625rem; }
  .hint { margin-top: 0.375rem; color: var(--color-ink-subtle); font-size: 0.75rem; line-height: 1.0625rem; }
  .control { width: 100%; min-height: 2rem; padding: 0.3125rem 0.625rem; border: 1px solid var(--color-line); border-radius: var(--radius-control); background-color: var(--color-surface-sunken); color: var(--color-ink); font: inherit; outline: none; transition: border-color 150ms, box-shadow 150ms; }
  .control::placeholder { color: var(--color-ink-subtle); opacity: 1; }
  .control:hover:enabled { border-color: var(--color-line-strong); }
  .control:focus { border-color: var(--color-accent); box-shadow: 0 0 0 3px color-mix(in srgb, var(--color-accent) 20%, transparent); }
  :host([disabled]) { opacity: 0.6; }
  @media (pointer: coarse) { .control { min-height: 2.75rem; font-size: 1rem; } }
`;

/** A form control with a label. Its `value` is text, taken from the attribute at first. */
class Field extends KitElement {
  static formAssociated = true;
  static shadow = { mode: "open", delegatesFocus: true };
  static attributes = {
    label: String,
    hint: String,
    name: String,
    placeholder: String,
    required: Boolean,
    disabled: Boolean,
  };
  constructor() {
    super();
    this.internals = this.attachInternals();
    this.current = null;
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
    this.update();
  }
  rendered() {
    const control = this.root.querySelector(".control");
    this.internals.setFormValue(this.formValue);
    this.internals.setValidity(control.validity, control.validationMessage, control);
  }
  /** The value has to be current before the app's own listener on this element runs. */
  read(event) {
    this.value = event.target.value;
  }
  changed() {
    this.dispatchEvent(new Event("change", { bubbles: true }));
  }
  submit(event) {
    if (event.key === "Enter" && !event.isComposing) this.internals.form?.requestSubmit();
  }
  template() {
    return html`
      ${this.label ? html`<label for="control">${this.label}</label>` : nothing}
      ${this.control()}
      ${this.hint ? html`<p class="hint">${this.hint}</p>` : nothing}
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
  static styles = FIELD_STYLES;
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
      ?required=${this.required}
      ?disabled=${this.disabled}
      .value=${this.value}
      @input=${this.read}
      @change=${this.changed}
    ></textarea>`;
  }
}

/** `options` are texts or `{ value, label }`. A placeholder is offered as the empty choice. */
class Select extends Field {
  static properties = ["options"];
  static styles = `${FIELD_STYLES}
    select { padding-right: 2rem; appearance: none; background-image: ${DOWN_ARROW}; background-position: right 0.625rem center; background-repeat: no-repeat; background-size: 1rem; text-overflow: ellipsis; }
  `;
  control() {
    const options = (this.options ?? []).map((option) =>
      typeof option === "string" ? { value: option, label: option } : option,
    );
    return html`<select
      id="control"
      class="control"
      aria-label=${this.label || this.placeholder || nothing}
      ?required=${this.required}
      ?disabled=${this.disabled}
      @input=${this.read}
      @change=${this.changed}
    >
      ${this.placeholder ? html`<option value="">${this.placeholder}</option>` : nothing}
      ${options.map(({ value, label }) => html`<option value=${value}>${label}</option>`)}
    </select>`;
  }
  /** The options have to exist before one can be selected. */
  rendered() {
    const select = this.root.querySelector("select");
    if (this.current === null && !this.hasAttribute("value")) this.current = select.value;
    select.value = this.value;
    super.rendered();
  }
}

/** Its state is `checked`; a form gets `value`, or "on", while it is. */
class Checkbox extends Field {
  static styles = `
    label { display: inline-flex; align-items: center; gap: 0.5rem; cursor: pointer; }
    input { flex: none; width: 1rem; height: 1rem; margin: 0; accent-color: var(--color-accent); cursor: inherit; }
    .hint { margin-top: 0.25rem; color: var(--color-ink-subtle); font-size: 0.75rem; }
    :host([disabled]) { pointer-events: none; opacity: 0.5; }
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
          ?required=${this.required}
          ?disabled=${this.disabled}
          .checked=${this.checked}
          @input=${this.read}
          @change=${this.changed}
        />
        <span>${this.label}<slot></slot></span>
      </label>
      ${this.hint ? html`<p class="hint">${this.hint}</p>` : nothing}
    `;
  }
}

class Switch extends Checkbox {
  static role = "switch";
  static styles = `${Checkbox.styles}
    input { position: relative; width: 2.25rem; height: 1.25rem; border-radius: 999px; appearance: none; background: var(--color-surface-active); transition: background-color 120ms; }
    input::after { position: absolute; inset: 0.125rem auto auto 0.125rem; width: 1rem; height: 1rem; border-radius: 50%; background: var(--color-surface); box-shadow: var(--shadow-e1); content: ""; transition: transform 120ms; }
    input:checked { background: var(--color-accent); }
    input:checked::after { transform: translateX(1rem); }
  `;
}

/** `tabs` are texts or `{ value, label, count }`; picking one sets `value` and fires `change`. */
class Tabs extends KitElement {
  static attributes = { value: String, label: String };
  static properties = ["tabs"];
  static styles = `
    nav { display: flex; flex-wrap: wrap; gap: 0.25rem; }
    button { display: inline-flex; gap: 0.375rem; min-height: 2rem; align-items: center; padding: 0 0.625rem; border: 0; border-radius: var(--radius-control); background: none; color: var(--color-ink-muted); font: inherit; font-weight: 500; cursor: pointer; transition: background-color 120ms; }
    button:hover { background: var(--color-surface-hover); color: var(--color-ink); }
    button[aria-current] { background: var(--color-surface-selected); color: var(--color-ink); }
    span { color: var(--color-ink-subtle); font-weight: 400; font-variant-numeric: tabular-nums; }
    @media (pointer: coarse) { button { min-height: 2.75rem; } }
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
    h2 { margin-bottom: 1rem; font-size: 1.125rem; font-weight: 600; line-height: 1.4; }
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
