/** The values an attribute takes; `true` when it takes any. */
type KitAttributes = Record<string, readonly string[] | true>;

const GAP = ["0", "1", "2", "3", "4", "5", "6", "8", "10", "12"];
const TONE = ["accent", "success", "warning", "danger", "info"];

const FIELD = {
  label: true,
  hint: true,
  error: true,
  name: true,
  placeholder: true,
  required: true,
  disabled: true,
  value: true,
} as const;

/** Every element of the UI kit, with its attributes and properties. */
export const KIT_ELEMENTS: Record<string, KitAttributes> = {
  "v-page": { heading: true, description: true, wide: true },
  "v-stack": { gap: GAP },
  "v-row": { gap: GAP, spread: true, align: ["end"] },
  "v-grid": { gap: GAP, column: true },
  "v-actions": {},
  "v-board": {},
  "v-column": { heading: true, count: true },
  "v-heading": { size: ["small"] },
  "v-text": { muted: true, small: true, strong: true, number: true, tone: TONE },
  "v-card": { heading: true, clickable: true },
  "v-list": {},
  "v-item": { heading: true, description: true, clickable: true },
  "v-stat": { label: true, value: true, hint: true, tone: TONE },
  "v-badge": { tone: TONE },
  "v-notice": { heading: true, tone: TONE },
  "v-empty": { heading: true },
  "v-progress": { value: true, max: true, label: true },
  "v-spinner": {},
  "v-button": {
    variant: ["primary", "quiet", "danger"],
    type: ["button", "submit"],
    label: true,
    disabled: true,
  },
  "v-input": { ...FIELD, type: true, min: true, max: true, step: true },
  "v-textarea": { ...FIELD, rows: true },
  "v-select": { ...FIELD, options: true },
  "v-date": { ...FIELD, mode: ["single", "range"], min: true, max: true },
  "v-checkbox": { ...FIELD, checked: true },
  "v-switch": { ...FIELD, checked: true },
  "v-rich-text": { ...FIELD, headings: true },
  "v-dropzone": {
    label: true,
    hint: true,
    error: true,
    name: true,
    required: true,
    disabled: true,
    accept: true,
    multiple: true,
    files: true,
  },
  "v-tabs": { tabs: true, value: true, label: true },
  "v-table": { columns: true, rows: true, clickable: true },
  "v-dialog": { heading: true, open: true },
};

/** What any element takes: HTML's own, and what the kit's rows and grids read from a child. */
export const COMMON_ATTRIBUTES = new Set([
  "class",
  "id",
  "style",
  "slot",
  "hidden",
  "title",
  "role",
  "tabindex",
  "grow",
  "wide",
]);
