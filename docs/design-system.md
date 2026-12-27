# Design system

The UI is styled with Tailwind CSS v4 in CSS-first mode. There is no
`tailwind.config.js`; everything is declared in `server/src/styles/`.

## Layers

```
server/src/styles/
  index.css      entry: tailwind, tokens, recipes, base
  tokens.css     the ONLY file with concrete colours, sizes and shadows
  theme.css      component recipes (@utility) built on those tokens
  components.css prose / markdown / long-form content
  ui/…           reserved for recipe files split out of theme.css
```

1. **Tokens** (`tokens.css`) declare a `@theme` block plus dark overrides for
   `[data-theme="dark"]` and `prefers-color-scheme`. Nothing else may contain
   hex values, rgb() literals or palette steps.
2. **Recipes** (`theme.css`) are `@utility` classes such as `button-primary`,
   `form-control` and `content-pane`. They only reference tokens.
3. **Components** (`server/src/components`) pick utilities. They must never use
   `neutral-*`, `primary-*`, `gray-*`, `red-*`, arbitrary hex, or raw
   `shadow-*`/`rounded-*` sizes for the things the tokens describe.

Class composition always goes through `cn()` from `utils/cn.ts`. It is a
`tailwind-merge` instance extended with the design-system type utilities, which
tailwind-merge would otherwise mistake for text colours and drop.

## Token contract

### Surfaces

| Token | Use |
| --- | --- |
| `bg-app` | window background behind every pane |
| `bg-surface` | floating panels: sidebar, docked panel |
| `bg-surface-elevated` | content cards, popovers, menus |
| `bg-surface-sunken` | inputs, table headers, search fields |
| `bg-surface-hover` | hover feedback on rows and controls |
| `bg-surface-selected` | selected row / active space |
| `bg-surface-active` | pressed feedback |

Only three elevations exist in the product: the window, floating panels
(`shadow-e2`) and overlays (`shadow-e3`, dialogs `shadow-e4`). Cards use
`shadow-e1`.

### Text

`text-ink`, `text-ink-muted`, `text-ink-subtle`, `text-ink-disabled`,
`text-ink-on-accent`.

### Lines

`border-line` for hairlines, `border-line-strong` for control borders,
`border-line-emphasis` for resize affordances and stronger dividers.
Menus and popovers use the translucent `surface-menu` (60% surface + 24px
backdrop blur, original contact/ambient shadow).

### Accent

`bg-accent` / `text-accent` (solid), `text-accent-text` (accessible label on
light surfaces), `bg-accent-soft` (tinted chips), `border-accent-line`.

A space's brand colour overrides **only** the accent roles plus a whisper tint
of `surface-hover` / `surface-selected`. Neutral surfaces stay neutral, so
every space shares the same layout language.

### Status

`danger`, `success`, `warning`, `info`, each with `-text`, `-soft` and `-line`.

### Type

UI: `text-ui-xs`, `text-ui-sm`, `text-ui`, `text-ui-lg`.
Reading: `text-prose`. Headings: `text-title-sm`, `text-title`, `text-title-lg`.
All carry their line height. Mobile bumps every step via a media query.

### Shape and motion

`rounded-control` (buttons, inputs, nav rows), `rounded-card` (content card),
`rounded-panel` (floating panel), `rounded-pill`.
Durations and easings: `--duration-fast/base/slow`, `--ease-standard`,
`--ease-out`, `--emphasized-curve`.

## Surface and state model

The app has one window chrome and three content states. They differ only in
what sits inside the main region; the sidebar, its inset and the toolbar
components are identical.

```
window: bg-app
├── sidebar            fixed, inset by --content-gutter (8px), rounded-panel, shadow-e2
└── main region        margin-inline-start: --inset-left (sidebar width)
    ├── page           content-pane: card, rounded-card, border-line, shadow-e1
    ├── viewport       no card: canvas and other full-bleed surfaces
    └── split          page + docked panel (surface, shadow-e3); insets shrink the card
```

`content-pane` is the only place that applies the gutter and card styling. It
uses `overflow: clip` so rounded corners never break sticky toolbars, and the
card is at least the viewport height so short documents still fill the window.

The sidebar has three widths, one panel: expanded (`280`), rail (below the
`--container-rail` breakpoint, 128px measured on the sidebar), and the mobile
drawer. Every sidebar element queries that same container, so the rail is never
partially collapsed; in the rail the icons are centered in a compact column.

## Primitives

- `components/Button.tsx` — `variant` (`primary`, `secondary`, `neutral`, `ghost`,
  `outline`), `tone` (`default`, `danger`), `size` (`medium`, `small`). It also
  exports `buttonClass()` for controls that cannot be a `<button>` (links,
  labels, custom elements).
- `components/IconButton.tsx` — `variant` (`ghost`, `outline`, `solid`), `size`
  (`small` 28px, `medium` 32px), and a `slot` passthrough for popover triggers.
- `components/Input.tsx` / `FormField` / `SwitchToggle` / `Tabs` — built on
  `form-control` and the semantic tokens.
- Recipes in `theme.css` for repeated shapes: `menu-item` (popover/context-menu
  rows, plus `menu-item-selected` / `menu-item-danger`), `button-link`
  (accent text actions, plus muted/danger variants), and `content-pane`.
- `ContextMenu` / `ContextMenuItem` / `SelectMenu` / `SelectItem` /
  `CommandPalatte` all compose those recipes; a menu surface is
  `surface-menu` + `rounded-panel` + `shadow-e3`.

When a control needs different markup (a link, an `a-list-item`, a table row),
use the recipe class rather than re-inventing the style. Avoid raw palette
classes and ad-hoc hex outside `tokens.css`.

## Canvas

The canvas keeps its own `--canvas-*` namespace in `canvas/ui/canvas.css` but
all of its values now point at semantic tokens. Two constraints:

- The renderer reads `--canvas-bg`, `--canvas-muted`, `--canvas-toolbar-bg`,
  `--canvas-toolbar-border`, `--canvas-grid-*`, `--canvas-ink-color` through
  `getComputedStyle` and `parseColor`, which understands hex and `rgb[a]` only.
  Keep those concrete (no `color-mix()`, no `oklch()`).
- Everything else in that file is plain CSS and can use any token.

## Migrating a component

1. Replace `bg-neutral-*` / `bg-white` with a surface role.
2. Replace `text-neutral-*` by hierarchy: primary copy, muted, subtle, disabled.
3. Replace `border-neutral-*` with `border-line` (or `line-strong` for controls).
4. Replace accent usage with accent roles; never use the accent for plain body
   text.
5. Replace one-off `shadow-*` and `rounded-*` with the elevation/radius roles.
6. Delete `dark:` overrides that only compensate for hard-coded colours.
7. Leave behaviour untouched.

Legacy names (`--color-neutral-*`, `--color-primary-*`, `--color-forground`,
`--text-size-*`, `--spacing-*xs`) are marked deprecated in `tokens.css` and
exist only until the migration finishes. `--color-foreground` is the corrected
alias and already works.

## Status

Done: token contract, semantic utilities, brand accent generation, window
chrome, floating sidebar (expanded and rail), content panes for document /
database / bot / settings / search / extension routes, docked panels, document
toolbar and title, sidebar navigation rows and space switcher, `/spaces`,
`cn()` class merging for the token utilities, resize affordances placed in the
gutters between resizable surfaces, button/icon-button/field/menu primitives,
menus and dialogs, document prose and editor chrome, canvas chrome (including
its selection accent).

Next: finish migrating the remaining feature screens (`WorkflowView`,
`JobsSettings`, `Search`, extensions settings, repository views) and the
remaining hand-rolled buttons in them, then delete the legacy palette aliases
and enforce `make styles-audit ARGS=--strict` in CI.
