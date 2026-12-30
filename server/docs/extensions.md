# Vektor Extension API

This document describes the API surface available to Vektor extensions.

There are two kinds. A [sandboxed app](#sandboxed-apps) (`entries.app`) is the one to
start with: it needs no build step, asks for named permissions, and can be previewed as
a draft before it goes live. An in-page extension (`entries.frontend`, `entries.view`)
runs with the user's full access, for what an app cannot do: actions, suggestions,
blocks, canvas elements and presence. Everything after the apps section is about those,
apart from the manifest, jobs and integrations, which both share.

## Sandboxed apps

```json
{
  "id": "crm",
  "name": "CRM",
  "version": "1.0.0",
  "entries": { "app": "app/main.js" },
  "permissions": ["documents:read", "documents:write"],
  "routes": [
    {
      "path": "crm",
      "title": "Customers",
      "menuItem": { "title": "Customers" },
      "placements": ["standalone", "home"]
    }
  ]
}
```

```js
import { html, onChange, records, state, view } from "vektor";

const app = state({ rows: null });
const load = async () => {
  app.rows = await records("<database-id>");
};

view("crm", () =>
  app.rows
    ? html`<v-page heading="Customers">
        <v-grid>
          ${app.rows.map((row) => html`<v-card heading=${row.properties.title}></v-card>`)}
        </v-grid>
      </v-page>`
    : html`<v-spinner></v-spinner>`,
);

onChange(load);
await load();
```

An app runs in an iframe with an opaque origin whose requests are blocked. It reaches the
space only through the `"vektor"` module, whose calls the page checks against the manifest's
`permissions` and makes as the user who is looking at it. Space owners add, update and
remove apps; editors and viewers use the installed ones, with their own access: an editor
can change what they can edit, while a viewer can only read. Browsers offer no way to block
WebRTC in there, so do not apply an app from somebody you would not trust with the data.

| Permission | Allows |
|------------|--------|
| `api` | The full API client as the user looking at the app, including uploads (covers the others) |
| `documents:read` | Reading documents, databases and uploaded files the user can open |
| `documents:write` | Creating, changing and archiving documents the user can edit |
| `jobs:run` | Running the app's own [jobs](#jobs) |

What is in the package is the source. Every `.js` file in `app/` is a module imported by
its path in the package (`import { x } from "app/other.js"`; relative imports do not
work), and every `.css` file there is loaded. Templates are
[lit-html](https://lit.dev/docs/libraries/standalone-templates/), exported by `"vektor"`.

### The `vektor` module

| Export | Purpose |
|--------|---------|
| `view(route, template)` | What a route of the manifest shows |
| `html`, `svg`, `nothing` | lit-html templates |
| `state(initial)` | An object that renders again when one of its own keys is assigned |
| `update()` | Renders again after changing anything else |
| `context` | `route`, `path` below it, `extensionId`, `spaceId`, `documentId`, `data`, `user`, `preview` |
| `records(databaseId)` | Every row of a database, cells as text in `properties` |
| `documents` | `list`, `get`, `search`, `create`, `update`, `archive` |
| `api` | The page's API client, called as the user looking at the app; needs the `api` permission |
| `onChange(listener)` | Called when documents of the space changed, or `context.documentId` did because the user opened another one (the app keeps running); returns an unsubscribe |
| `runJob(jobId, inputs)` | Runs one of the app's jobs and returns its outputs |
| `fileUrl(url)` | An object URL for an uploaded file |
| `openDocument`, `openApp`, `openUrl` | Navigation; `openUrl` asks the user first |
| `toast(message, type)` | `info`, `success` or `error` |

### API client

`api` exposes the same client the Vektor page uses, as the user looking at
the app, limited to what that user may do: an editor can change and upload,
while a viewer can only read. Methods take `context.spaceId` where one is
needed:

```js
const { url } = await api.uploads.post(context.spaceId, file, file.name);
const fileDoc = await api.document.get(context.spaceId, documentId);
await documents.update(documentId, { headerImage: url });
```

`uploads.post(spaceId, file, filename)` takes a `File` or `Blob` — from a
file input, drag and drop or a paste event — and resolves to a permanent
upload URL in the space. `uploads.get(spaceId)` lists the space's uploads.
Callbacks, subscriptions and streams (realtime rooms, canvas transport)
cannot cross the sandbox.

### UI kit

Custom elements, defined in every app, that carry their styles in a shadow root and follow
Vektor's design tokens in both themes. Lists and objects are properties, the rest attributes.

| Element | Attributes and properties |
|---------|---------------------------|
| `v-page` | `heading` (hidden where a panel already shows the same title), `description`, `wide`; slot `actions` for tabs, search and buttons, on the same row. The header stays in place while the content scrolls |
| `v-stack`, `v-row` | `gap`, in Tailwind's steps from `0` to `12`; on a row `spread`, `align="end"`, and `grow` on a child |
| `v-grid` | `column`: the least width of a column; `gap`; `wide` on a child spans the row |
| `v-actions` | the buttons that end a form or dialog |
| `v-board`, `v-column` | `heading`, `count` on a column. Directly inside `v-page` a board fills the height and its columns scroll on their own |
| `v-card` | `heading`, `clickable`; slot `actions` |
| `v-list`, `v-item` | `heading`, `description`, `clickable`; slots `start`, `end` |
| `v-stat` | `label`, `value`, `hint`, `tone` |
| `v-table` | `.columns` (`{ key, label, align, render }`), `.rows`, `clickable`; event `rowclick`; slot `empty` |
| `v-heading`, `v-text` | `size="small"`; `muted`, `small`, `strong`, `number`, `tone` |
| `v-badge`, `v-notice` | `tone="accent\|success\|warning\|danger\|info"`; `heading` on a notice |
| `v-empty`, `v-spinner`, `v-progress` | `heading`, slot `actions`; none; `value`, `max`, `label` |
| `v-button` | `variant="primary\|quiet\|danger"`, `type="submit"`, `label`, `disabled` |
| `v-input`, `v-textarea`, `v-select` | `label`, `hint`, `error`, `name`, `placeholder`, `required`, `disabled`, `.value`; `type`, `min`, `max`, `step`; `rows`; `.options` |
| `v-date` | `label`, `hint`, `error`, `name`, `placeholder`, `required`, `disabled`, `min`, `max`; `.value` is `YYYY-MM-DD`, or `start/end` with `mode="range"`; event `change` |
| `v-checkbox`, `v-switch` | `label`, `hint`, `name`, `value`, `.checked` |
| `v-rich-text` | `label`, `hint`, `error`, `name`, `placeholder`, `required`, `disabled`, `headings`; `.value` is markdown, written by its toolbar or Mod-B, Mod-I and Mod-Shift-7/8; events `input` and `change` |
| `v-dropzone` | `label`, `hint`, `error`, `name`, `required`, `disabled`, `accept`, `multiple`; `.files`, and `event.detail.files` with `change`; takes drops and pastes, and shows the files with image previews |
| `v-tabs` | `.tabs` (`{ value, label, count }`), `value`; event `change` |
| `v-dialog` | `heading`, `open`; event `close` |

Controls take part in a surrounding `<form>`: `FormData`, `required` and `reset()` work.
A `v-dropzone` with `multiple` keeps its files out of `FormData`; read `.files` instead.
An app's own CSS and elements can use the design tokens: colours (`--color-ink`,
`--color-line`, …), distances (`--spacing-1` to `--spacing-16`), text sizes
(`--text-xs` to `--text-2xl`), `--radius-…` and `--shadow-…`.

### Drafts

`POST /api/v1/spaces/:spaceId/extension-drafts` saves a zipped app for review. Any editor
can, and so can an agent on their behalf, because a draft changes nothing. From a terminal,
`vektor extension draft <directory>` does the same. Code that cannot
work is refused with the lines to fix: syntax errors, imports that do not exist, unclosed
elements, and elements, attributes or values the UI kit does not have. There is one
draft per app. Everyone who edits the space sees it in a docked panel, opened from **Apps** in
the sidebar and by itself while the bot building it is at work, and every save shows up there at
once. The preview shows real data it cannot change. Members who manage extensions apply it,
which installs exactly the package they were shown.

Only sandboxed apps can be drafts, since any other extension would run in the page of
whoever previews it.

## Versions

Updating an extension of either kind keeps the package it replaces, up to ten of them.
**Versions**, on the extension in the space settings, restores one, which in turn keeps the version it
replaces.

## Extension Structure

An extension requires a `manifest.json` and at least one entry point:

```json
{
  "id": "my-extension",
  "name": "My Extension",
  "version": "1.0.0",
  "description": "Does something ripper",
  "entries": {
    "frontend": "dist/main.js",
    "view": "dist/view.js"
  },
  "routes": [
    {
      "path": "dashboard",
      "title": "My Dashboard",
      "menuItem": {
        "title": "Dashboard",
        "icon": "assets/dashboard.svg"
      }
    }
  ]
}
```

### Manifest Fields

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `id` | `string` | Yes | Unique extension identifier |
| `name` | `string` | Yes | Display name |
| `version` | `string` | Yes | Semantic version |
| `description` | `string` | No | Short description |
| `entries.app` | `string` | No | Path to a [sandboxed app](#sandboxed-apps) in `app/`; excludes the two below |
| `permissions` | `array` | No | What a sandboxed app may do |
| `entries.frontend` | `string` | No | Path to frontend JS entry (actions, etc.) |
| `entries.view` | `string` | No | Path to view JS entry (standalone views) |
| `routes` | `array` | No | Custom view routes |
| `jobs` | `array` | No | Sandboxed server-side jobs |
| `integrations` | `array` | No | OAuth providers the extension contributes |

### Routes

Define standalone views your extension provides. Routes are accessible at `/:spaceSlug/x/:path`:

```json
{
  "routes": [
    { "path": "analytics", "title": "Analytics Dashboard" },
    { "path": "analytics/reports", "title": "Reports" }
  ]
}
```

Set `placements` on a route to render it in additional locations. `"standalone"` is
the default, `"inline"` makes it available through the Add Content menu, and
`"document"` renders it beside standard documents on desktop. `"database"` adds
it to the database's **+ View** picker; after a user adds and selects it,
`ctx.documentId` is the current database document ID while the view is mounted.
`"workflow"` replaces the result body of a workflow run: `ctx.documentId` is the
workflow document and the render function's second argument is the prepared
result. `"panel"` renders it in a dockable floating panel — see
[Panels](#panels). `"home"` lets a space choose the route as the page it opens with,
under **Settings → General → Layout**. `"page"` remains accepted as a deprecated alias for
`"standalone"`.

For example, a Kanban view that is only available on databases uses one
placement:

```json
{
  "path": "kanban",
  "title": "Kanban",
  "placements": ["database"]
}
```

A workflow result renderer takes over the Results pane body for every workflow
run in the space:

```json
{
  "path": "workflow-result",
  "title": "Workflow Result",
  "placements": ["workflow"]
}
```

### Menu Items

Add a `menuItem` to a route to show it in the sidebar navigation:

```json
{
  "routes": [
    {
      "path": "analytics",
      "title": "Analytics Dashboard",
      "menuItem": {
        "title": "Analytics",
        "icon": "assets/analytics.svg"
      }
    },
    {
      "path": "analytics/reports",
      "title": "Reports"
    }
  ]
}
```

Only routes with `menuItem` defined appear in the navigation, where a space can reorder and hide them. The `icon` field is optional and accepts either inline SVG markup or a `.svg` file path within the extension package.

## Entry Point

Your frontend entry must export `activate` and optionally `deactivate` functions:

```ts
import type { ExtensionContext } from "@vektorapp/server/src/extensions/manager";

export function activate(ctx: ExtensionContext): void {
  // Set up your extension here
}

export function deactivate(ctx: ExtensionContext): void {
  // Clean up resources here (actions are auto-cleaned)
}
```

## ExtensionContext

The context object passed to `activate` and `deactivate`:

| Property | Type | Description |
|----------|------|-------------|
| `extensionId` | `string` | Your extension's ID |
| `spaceId` | `string` | Current space ID |
| `route` | `string \| null` | Current route path if rendering a view |
| `documentId` | `string \| null` | Current document ID for an embedded document/database view |
| `api` | `ApiClient` | Vektor API client |
| `actions` | `Actions` | Action registration |
| `views` | `Views` | View registration for custom routes |
| `panels` | `Panels` | Open, close or toggle `"panel"` routes |
| `suggestions` | `Suggestions` | Suggestion provider registration |
| `getActiveEditor()` | `() => Editor \| null` | Returns the active TipTap editor instance |
| `collaboration` | `{ ydoc: Y.Doc; clientId: number } \| null` | Active Yjs document (on a canvas, its shared extension state) and peer ID; null outside canvas/editor |
| `presence` | `Presence` | Ephemeral extension presence rooms |
| `canvas` | `Canvas` | Inspector panels and image processors for canvas elements |

## Actions

Register commands that appear in the command palette:

```ts
export function activate({ actions }: ExtensionContext): void {
  actions.register("greet", {
    title: "Say G'day",
    description: "A friendly greeting",
    group: "extensions",
    run: async () => {
      alert("G'day mate!");
    },
  });
}

export function deactivate({ actions }: ExtensionContext): void {
  // Optional: actions registered via ctx.actions are auto-cleaned
  actions.unregister("greet");
}
```

### ActionOptions

| Property | Type | Required | Description |
|----------|------|----------|-------------|
| `title` | `string` | No | Display name in command palette |
| `description` | `string` | No | Short description |
| `icon` | `() => string` | No | Icon renderer function |
| `group` | `string` | No | Group in command palette (default: "other") |
| `run` | `() => Promise<void>` | Yes | Function to execute |

Action IDs are automatically namespaced with your extension ID (e.g., `my-extension.greet`).

## Views

Views use a separate entry point (`entries.view`) from frontend actions (`entries.frontend`). This keeps your action code lightweight and loads view code only when needed.

Register view renderers for your custom routes:

```ts
// src/view.ts - loaded via entries.view
export function activate({ views }: ExtensionContext): void {
  views.register("dashboard", (container) => {
    // Render your view into the container element
    container.innerHTML = `
      <style>
        .dash { height: 100%; overflow-y: auto; padding: 24px;
                font-family: var(--font-sans, system-ui, sans-serif); }
        .dash h1 { font-size: var(--text-size-large, 17px); margin: 0 0 8px; }
      </style>
      <div class="dash">
        <h1>My Dashboard</h1>
        <p>G'day! This is a custom extension view.</p>
      </div>
    `;

    // Optionally return a cleanup function
    return () => {
      console.log("View unmounted");
    };
  });
}

export function deactivate({ views }: ExtensionContext): void {
  views.unregister("dashboard");
}
```

### View Render Function

The render function receives a container `HTMLElement` and can optionally return a cleanup function. Async renderers are supported:

```ts
type ViewRenderFn = (
  container: HTMLElement,
  data?: unknown,
) => void | (() => void) | Promise<void | (() => void)>;
```

`data` is set by the placement that mounts the view. A `"workflow"` view
receives the selected run's prepared result. The first enabled extension route
with the `"workflow"` placement renders the result body; other extensions keep
their route for other placements:

```ts
{
  runId: string;
  status: string;
  title: string | null;
  html: string | null; // sanitized HTML output
  data: Record<string, unknown>[] | null; // table rows from `data` or `result`
  resultUrl: string | null; // result JSON artifact
  documentHref: string | null; // produced document, resolved
  documentTitle: string | null;
  fileUrl: string | null; // produced file
  fileName: string | null;
}
```

Views are rendered when navigating to `/:spaceSlug/x/:routePath` or when a host
placement such as `"inline"`, `"document"`, `"database"` or `"workflow"` selects
the route.
The extension is activated if not already loaded, then the registered view
renderer is called.

### Using a Framework

You can use any framework (Vue, React, etc.) to render views:

```ts
import { createApp } from "vue";
import DashboardView from "./DashboardView.vue";

export function activate({ views }: ExtensionContext): void {
  views.register("dashboard", (container) => {
    const app = createApp(DashboardView);
    app.mount(container);

    return () => {
      app.unmount();
    };
  });
}
```

### Styling

Views render inside a shadow root, so no app stylesheet reaches them: Tailwind
classes and app component CSS do not apply, and every view ships its own
`<style>` block inside the container.

CSS custom properties do inherit across that boundary, so use the app's design
tokens instead of hardcoded values — they are remapped for dark mode, and a
literal `#fff` background is a light-mode-only extension:

```css
color: var(--color-neutral-500, #6e6e6e);
background: var(--color-background, #fff);
border-radius: var(--radius-md, 8px);
font-family: var(--font-sans, system-ui, sans-serif);
```

| Group | Tokens |
|-------|--------|
| Text / UI colour | `--color-neutral-10` … `--color-neutral-950` (10 is white in light mode, inverted in dark) |
| Brand | `--color-primary`, `--color-primary-10` … `--color-primary-950`; primary action is `--color-primary-600` |
| Surfaces | `--color-background`, `--color-neutral-50` (sunken), `--color-neutral-100` (borders) |
| Type | `--font-sans`, `--text-size-small` (12px) … `--text-size-hero`, with matching `--line-height-*` |
| Space, radius | `--spacing-6xs` (2px) … `--spacing-5xl` (160px), `--radius-sm` (6px) … `--radius-2xl`, `--radius-full` |

The neutrals are the shell's own; the primary scale is generated per space from
the brand colour in its general settings. Take accents from `--color-primary-*`
and text, borders and surfaces from `--color-neutral-*`, and the view re-skins
itself per space and per theme for free.

Colours the app does not define — pass, warn, fail — are declared once as local
custom properties on your root element and reused. Check both themes with
`document.documentElement.dataset.theme = "dark"`.

#### The view scrolls itself

A standalone or database view is mounted into a 100%-height box inside an
`overflow: hidden` ancestor. The app never scrolls for you, so content past the
fold is clipped and the page looks frozen unless your root element is the scroll
container:

```css
.root {
  height: 100%;
  overflow-y: auto;
  overscroll-behavior: contain; /* don't chain to the app behind it */
  padding: 24px 24px 64px;
}

/* Max width on an inner wrapper, not on the scroll container, or the scrollbar
   ends up in the middle of a wide screen instead of at its edge. */
.root__page {
  max-width: 1480px;
  margin: 0 auto;
}
```

`height: 100%` degrades to `auto` where no ancestor constrains the height, so the
same rule is safe in the document column too.

## Panels

A route with the `"panel"` placement renders in a floating panel the user can
drag, resize and dock to either side; on mobile it opens as a dialog. The
route's `title` becomes the panel header and a command palette entry that
toggles it.

```json
{ "path": "notes", "title": "Notes", "placements": ["panel"] }
```

Open it from your own code with `ctx.panels.open(path)`, `close(path)` or
`toggle(path)`; the path must be one of your `"panel"` routes. The panel stays
mounted across navigation, so read `ctx.documentId` when you need the open
document.

```ts
ctx.actions.register("notes.open", {
  title: "Open notes",
  run: async () => ctx.panels.open("notes"),
});
```

## API Client

Access the Vektor API through `ctx.api`:

```ts
export function activate({ api, spaceId }: ExtensionContext): void {
  // Fetch documents in current space
  const { documents } = await api.documents.get(spaceId);

  // Other API methods available on api.*
}
```

## Editor Access

Get the active TipTap editor instance to manipulate document content:

```ts
export function activate({ actions, getActiveEditor }: ExtensionContext): void {
  actions.register("insert-greeting", {
    title: "Insert Greeting",
    run: async () => {
      const editor = getActiveEditor();
      if (!editor) {
        alert("No active editor!");
        return;
      }

      // Insert text at cursor
      editor.commands.insertContent("G'day mate!");
    },
  });
}
```

### Common Editor Operations

```ts
const editor = getActiveEditor();
if (!editor) return;

// Insert content at cursor position
editor.commands.insertContent("Hello world");

// Insert HTML content
editor.commands.insertContent("<strong>Bold text</strong>");

// Get current selection
const { from, to } = editor.state.selection;

// Get selected text
const selectedText = editor.state.doc.textBetween(from, to);

// Replace selection
editor.commands.insertContentAt({ from, to }, "Replacement text");

// Toggle formatting
editor.commands.toggleBold();
editor.commands.toggleItalic();
editor.commands.toggleStrike();

// Set heading
editor.commands.setHeading({ level: 2 });

// Insert a link
editor.commands.setLink({ href: "https://example.com" });

// Focus the editor
editor.commands.focus();

// Check if editor is editable
const canEdit = editor.isEditable;

// Get document as HTML
const html = editor.getHTML();

// Get document as JSON
const json = editor.getJSON();

// Get plain text
const text = editor.getText();
```

The editor is a [TipTap Editor](https://tiptap.dev/docs/editor/api/editor) instance. Refer to TipTap documentation for the full API.

## Suggestions

Register slash-command or trigger-character providers for the editor:

```ts
export function activate({ suggestions }: ExtensionContext): void {
  suggestions.register("my-ext.commands", {
    char: "/",
    items: async (query) => [
      { id: "heading", label: "Heading", description: "Insert a heading" },
      { id: "list", label: "Bullet List", description: "Insert a bullet list" },
    ].filter((item) => item.label.toLowerCase().includes(query.toLowerCase())),
    onSelect: (item, editor) => {
      if (item.id === "heading") {
        editor.chain().focus().setHeading({ level: 1 }).run();
      } else if (item.id === "list") {
        editor.chain().focus().toggleBulletList().run();
      }
    },
  });
}

export function deactivate({ suggestions }: ExtensionContext): void {
  suggestions.unregister("my-ext.commands");
}
```

Providers are global — they activate in any editor that opens, not just the one active at registration time.

## Blocks

`ctx.blocks` adds block types to documents. A block is one atom in the document with its own editing UI, which your extension renders. Every registered type appears in the Add Content and `/` menus.

```ts
export function activate({ blocks }: ExtensionContext): void {
  blocks.register("quote", {
    title: "Quote",
    description: "A quote with its author",
    icon: '<svg viewBox="0 0 16 16">…</svg>',
    defaults: { text: "", author: "" },
    render(container, { props, update }) {
      const input = document.createElement("textarea");
      input.value = (props as { text: string }).text;
      input.addEventListener("change", () => update({ ...(props as object), text: input.value }));
      container.append(input);
      return {
        // Called when the props change, e.g. by a collaborator. Keep focus by updating in place.
        update(next) {
          props = next;
          input.value = (next as { text: string }).text;
        },
      };
    },
  });
}
```

A block is stored as `<vektor-block data-block="<extension id>.<name>" data-props="<URI-encoded JSON>"></vektor-block>`, so a site that reads a document's published HTML can render it from its props. Props are any JSON value.

- **`render`** mounts the editing UI into `container` and returns `{ update?, destroy? }`. Without `update`, the block is mounted again whenever its props change.
- **`view`** (optional) renders the block in read mode. Without it, read mode shows the block's title. Viewers and share links do not load extensions, so they always see the title.
- **Props are data, not markup.** They are not sanitized, so never assign them to `innerHTML`, and check URLs before using them.
- **Blocks of a type that is not loaded** — an extension that is uninstalled, or not loaded yet — show a placeholder and keep their props. They mount once the type is registered.

The built-in "HTML Block" is the block type `html`, with the props `{ html }`. Its HTML is sanitized like the rest of the document. Markup the editor has no node for becomes an `html` block.

## Collaboration

When a canvas or document is open, `ctx.collaboration` provides access to the shared Yjs document:

```ts
export function activate({ collaboration }: ExtensionContext): void {
  if (!collaboration) return; // no document open yet

  const { ydoc, clientId } = collaboration;

  // Store synced state under a namespaced key
  const yState = ydoc.getMap("game.mygame");
  yState.set("score", 0);

  // Observe changes from any peer
  yState.observe(() => {
    console.log("score:", yState.get("score"));
  });
}
```

`collaboration` is `null` when no canvas or document is open. Always guard against it.

On a canvas, the Y.Doc is the body of one object the canvas keeps for
extensions: it syncs to every peer and is stored with the canvas, but it is not
the canvas's shapes, which live in the canvas's own object store. A canvas
restored from a revision replaces it, and `collaboration` then holds a new doc.

## Canvas

Extensions can add a panel to the canvas properties sidebar and replace the
pixels an image paints. Both keep their data in one slot per extension on the
shape, `shape.data["extension:<extensionId>"]`, so it syncs to every peer and
undoes like any other edit.

```ts
export function activate(ctx: ExtensionContext): void {
  ctx.canvas.inspectors.register("adjust", {
    types: ["image"],
    title: "Adjust",
    render(container, handle) {
      const input = document.createElement("input");
      input.type = "range";
      const sync = () => {
        input.value = String(handle.data<{ exposure?: number }>()?.exposure ?? 0);
      };
      input.oninput = () => handle.update({ exposure: Number(input.value) });
      container.append(input);
      sync();
      return handle.subscribe(sync);
    },
  });

  ctx.canvas.processors.register("adjust", {
    types: ["image"],
    async process({ params, source }) {
      return applyAdjustments(source, params); // any TexImageSource
    },
  });
}
```

- **Inspectors** render into a shadow root while one shape of a listed type is
  selected. `handle.subscribe` fires on every change to the shape, including
  a peer's.
- **Processors** run only for shapes that have data in your slot, once per
  change of that data and resolution tier; a newer request aborts the older
  one. On screen `source` is a preview tier (at most 1280px), and when a
  section is exported it is the original, so heavy pipelines only run at full
  resolution on export. `sourceKey` names those pixels, for caching work on them.
  Call `progress(image)` to show a quick low-resolution pass before the final
  one resolves. A rejected job is shown to the user and not retried until the
  data changes.
- When several extensions edit one image, their processors run by `order`
  (lower first, ties in registration order), each receiving the previous one's
  output as `source`. Put retouching that reads raw pixels before colour
  grading: then a grading change does not change its input or void its caches.
- The panel header has an eye toggle that writes `disabled: true` into your
  slot; while it is set, your processor is skipped and the image paints
  unedited. Keep that key free in your own data.
- Registrations are removed automatically when the extension unloads.

### Edit modes

An inspector can hand the pointer over its shape to an **edit mode**, for tools
such as a healing brush. While it runs, presses over the canvas go to the mode
instead of selecting or moving; panning (middle or right button) and wheel zoom
keep working. It ends on Escape, a selection or tool change, the shape's
deletion, or when the panel closes.

```ts
button.onclick = () =>
  handle.beginEdit({
    onPointerDown(input, session) { stroke = [input.local]; },
    onPointerMove(input, session) {
      stroke.push(...input.samples);
      session.setOverlay([{ kind: "path", points: stroke, width: radius * 2, color: "rgba(224,36,94,.35)" }]);
    },
    onPointerUp(input, session) {
      session.setOverlay([]);
      handle.update({ strokes: [...strokes, { points: stroke, radius }] });
    },
    onHover(input, session) {
      session.setOverlay(input ? [{ kind: "circle", center: input.local, radius, stroke: "#fff" }] : []);
    },
    onKey(event) { /* "[" / "]" resize the brush */ return false; },
  });
```

- Points are **local**: 0..1 across the shape's frame with rotation removed, so
  strokes stored in the slot apply to the preview and the original alike.
- `session.scale()` converts local units to screen pixels at the current zoom;
  `onView` fires when it changes.
- `session.setCursor(css)` replaces the canvas cursor, e.g. a data-URL ring.
- `session.setOverlay(items)` draws paths, circles and rects over the shape in
  the overlay pass; they are never stored or exported. A translucent path covers
  each pixel once.
- Large assets such as `.wasm` binaries are served with their proper MIME type;
  a package may be up to 64 MB.

## Extension presence rooms

For live, non-document features such as a game, use an explicit extension
presence room. These rooms are ephemeral, scoped to the current space and
extension, and work from standalone routes. Vektor supplies the signed-in user's
profile and enforces extension access on the server.

```ts
export function activate(ctx: ExtensionContext): void {
  ctx.views.register("lobby", async (container) => {
    const room = await ctx.presence.connect("main", {
      state: { status: "ready" },
    });
    const unsubscribe = room.subscribe((event) => {
      // presence-snapshot, presence-update, or presence-leave
      console.log(event);
    });

    return () => { unsubscribe(); room.leave(); };
  });
}
```

Call `room.update(state)` to publish the latest local state. The room is not
persisted and must not be used as document storage.

### Leader election

`clientId` is the Yjs numeric peer ID. The peer with the lowest `clientId` among currently connected peers is a stable, self-healing host — if the host disconnects, the next-lowest peer takes over. Use this to assign one peer as the authority for writes that must not conflict (random events, turn advancement, etc.):

```ts
// In the view entry where you have access to awareness/presence
const connectedClientIds = getConnectedClientIds(); // from your own presence tracking
const isHost = clientId === Math.min(...connectedClientIds);
```

## Example Extension

### Actions Only

```ts
import type { ExtensionContext } from "@vektorapp/server/src/extensions/manager";

export function activate({ actions, api, spaceId, getActiveEditor, collaboration }: ExtensionContext): void {
  actions.register("word-count", {
    title: "Show Word Count",
    description: "Display document word count",
    group: "extensions",
    run: async () => {
      const editor = getActiveEditor();
      if (!editor) {
        alert("No document open");
        return;
      }

      const text = editor.getText();
      const words = text.trim().split(/\s+/).filter(Boolean).length;
      alert(`Word count: ${words}`);
    },
  });

  actions.register("list-docs", {
    title: "List Documents",
    description: "Show all documents in space",
    group: "extensions",
    run: async () => {
      const { documents } = await api.documents.get(spaceId);
      const names = documents.map((d) => d.title).join("\n");
      alert(`Documents:\n${names}`);
    },
  });
}

export function deactivate(): void {
  // Actions auto-cleanup, nothing to do here
}
```

### With Custom View

```json
// manifest.json
{
  "id": "analytics",
  "name": "Analytics",
  "version": "1.0.0",
  "entries": {
    "frontend": "dist/main.js",
    "view": "dist/view.js"
  },
  "routes": [
    {
      "path": "analytics",
      "title": "Analytics",
      "menuItem": { "title": "Analytics" }
    }
  ]
}
```

```ts
// src/view.ts - separate entry for views
import type { ExtensionContext } from "@vektorapp/server/src/extensions/manager";

export function activate({ views, api, spaceId }: ExtensionContext): void {
  views.register("analytics", async (container) => {
    const { documents } = await api.documents.get(spaceId);
    
    container.innerHTML = `
      <style>
        .an { height: 100%; overflow-y: auto; padding: 24px;
              font-family: var(--font-sans, system-ui, sans-serif);
              color: var(--color-neutral-900, #141414); }
        .an__grid { display: grid; gap: 16px;
                    grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); }
        .an__card { padding: 16px;
                    background: var(--color-background, #fff);
                    border: 1px solid var(--color-neutral-100, #e6e6e6);
                    border-radius: var(--radius-md, 8px); }
        .an__label { font-size: var(--text-size-small, 12px);
                     color: var(--color-neutral-500, #6e6e6e); }
      </style>
      <div class="an">
        <h1>Analytics</h1>
        <div class="an__grid">
          <div class="an__card">
            <p class="an__label">Total Documents</p>
            <p>${documents.length}</p>
          </div>
        </div>
      </div>
    `;
  });
}

export function deactivate({ views }: ExtensionContext): void {
  views.unregister("analytics");
}
```

## Conventions

None of this is enforced by the API. It is what makes an extension read as part
of the app rather than as an embedded foreign tool.

**Lifecycle.** Every `register` has a matching `unregister` in `deactivate`, and
the render function returns its teardown. Anything attached outside the container
— `window`/`document` listeners, observers, timers, intervals, object URLs,
subscriptions — is removed there; DOM inside the container is thrown away for you.
For live updates use `api.subscribeToTopics(...)` with a debounced refresh rather
than polling.

**Dependencies.** Default to none. The platform covers more than people expect:
`DecompressionStream`, `DOMParser`, `ResizeObserver`, `IntersectionObserver`,
`structuredClone`, `Intl`, `crypto.randomUUID`. Add a dependency only when the
alternative is hundreds of lines of error-prone code — a PDF parser, a spreadsheet
reader — and keep it in the extension's own `package.json`.

**Rendering.** Build the static shell once as a template string, assign it with
`container.innerHTML`, then keep references to the parts that change and repaint
those in place; a full re-render on every state change loses scroll position,
focus and iframe state. Never interpolate data into an HTML string — file names,
document titles and error messages go in via `textContent`.

**Robustness.** One bad input must not take down the view: process items in a loop
with `try`/`catch` per item and render the failure as its own card with the reason
in it. Wrap `localStorage` access in `try`/`catch`, since private mode throws.
Never fail silently — if something was skipped, say so in the status line. Empty,
loading and error states are part of the design; every view needs all three.

**Untrusted content.** Render uploaded files and third-party HTML in an iframe
with `srcdoc` and `sandbox="allow-scripts allow-modals allow-pointer-lock"`. Never
add `allow-same-origin` to a sandbox that also has `allow-scripts` — together they
hand the content the app's origin. The frame inherits the app's CSP, which breaks
two assumptions people bring from a local test page: `connect-src` has no `data:`,
so a `fetch` rewritten to a `data:` URI is blocked, and `script-src` permits
WebAssembly through `'wasm-unsafe-eval'` but not JavaScript `'unsafe-eval'`, so
`eval` and `new Function` throw. Both are silent failures outside the app, so test
embedded content behind the same headers.

**Persisted state.** Small preferences go to `localStorage` under
`"<extension-id>:<key>"`. Anything a colleague should also see belongs in the
space: a database document, or a `_`-prefixed JSON property on a document (keys
starting with `_` are hidden in the UI).

## Building and Packaging

The CLI scaffolds, builds and uploads. All of them take the extension id, and
`package`, `upload` and `draft` default to the current folder when you leave it out:

```bash
vektor extension init <extension-id>      # scaffolds a sandboxed app in ./
vektor extension pull <extension-id>      # unpacks an installed one; --draft for its draft
vektor extension draft [directory]        # saves an app for review in the space
vektor extension create <extension-id>    # scaffolds a built extension
vektor extension package <extension-id>   # runs the build, bumps the version, zips
vektor extension upload <extension-id>    # uploads the zip to a space
vektor extension install <extension-id>   # installs from the server's store
```

`upload` takes its token and space from whatever `vektor login` stored in
`~/.config/vektor/config.json`, both overridable per-run with `VEKTOR_ACCESS_TOKEN`
(required) and `VEKTOR_SPACE_ID` (the space the token belongs to). The server
comes from `VEKTOR_HOST` alone and defaults to localhost. A zip can also be uploaded
through the extensions management UI. For a sandboxed app `package` runs no build and zips
`app/` as it is.

## Installing from the store

`install` is the other direction: instead of pushing a local zip, it asks the
server to fetch a published one from its configured extension store. Only the id
and an optional version cross the wire — the server resolves the version through
the registry, verifies the SHA-256 the registry published, and re-validates the
manifest inside the package before anything is stored. The result records where
it came from (`source: "marketplace"`, `sourceRef: "<id>@<version>"`,
`sourcePublisher`), which is what lets a space tell later which of its
extensions were reviewed and which were side-loaded.

```bash
vektor extension install kanban          # latest published version
vektor extension install kanban 1.1.33   # a specific one
```

The same thing happens from **Settings → Extensions → Store** in the app.
Installing needs the space-wide `manage_extensions` capability, exactly as
uploading does: either way the extension's code ends up running in every
member's browser.

Two environment variables govern this:

| Variable | |
|---|---|
| `VEKTOR_MARKETPLACE_URL` | Base URL of the store to browse. Anyone can host one; unset, it is `https://www.vektorapp.org`. Only the origin is used, and every request is pinned to it. Set it empty to turn the store off. |
| `VEKTOR_EXTENSION_ALLOWED_SOURCES` | Which origins a space accepts extensions from: `upload`, `marketplace`, `system`. All three unless set. `marketplace` alone disables direct zip uploads. |

The registry contract, and how to run your own, is in
[extension-registry.md](./extension-registry.md).

The build is one line in `package.json` and needs no bundler config:

```json
{
  "name": "my-extension",
  "scripts": {
    "build": "bun build src/view.ts --outdir dist --format esm --target browser"
  }
}
```

`bun build` follows imports, so splitting a view into modules costs nothing — do
it once `view.ts` passes a few hundred lines. Add `src/main.ts` to the command
only when the extension has a frontend entry: if you only have actions you need
`entries.frontend`, if you only have views you need `entries.view`.

`create` writes to `extensions/<extension-id>` relative to the current directory.
`package` bumps the patch version in the manifest, runs the build script, and
zips `manifest.json`, everything under `dist/`, and the files sitting beside them
— other subdirectories are not included, so referenced assets belong in `dist/`.

### Before you package

- `tsc` clean under strict and `noUncheckedIndexedAccess`, Biome check clean
- `activate` registers, `deactivate` unregisters, render returns a teardown, and
  no listener, observer or timer survives it
- No hardcoded colours; light and dark both checked
- The view scrolls inside itself — check with more content than fits a screen
- Empty, loading, error and "one item failed" states all render
- User-supplied strings go in via `textContent`; untrusted markup is sandboxed
- Keyboard reachable, `aria-live` on the status line, truncated text has `title`
- Tried against real input, not only a happy-path fixture

## Jobs

A job is a bundled JavaScript file that runs inside Vektor's sandboxed JS VM —
not in Node. It gets its arguments from the `input` global and declares its
result by calling `output()`:

```ts
// src/jobs/word-count.ts
const { documentId } = input as { documentId: string };
if (!documentId) throw new Error("Missing required input: documentId");

const content = await readDocument(documentId);
log(`Read ${content.length} bytes`);

await output({
  words: { type: "text", value: String(content.trim().split(/\s+/).length) },
});
```

Throwing fails the job; the message lands in the run log. Ambient types for
every global are in `extensions/job-runtime.d.ts`.

Declare each job in the manifest. `description` on the job and on each input
and output is what the agent reads (via `list_extensions`) to discover a job
and call it from a workflow, so say what the job does and what each field means:

```json
{
  "jobs": [
    {
      "id": "word-count",
      "name": "Word count",
      "description": "Counts the words in a document's content.",
      "entry": "dist/jobs/word-count.js",
      "inputs": {
        "documentId": { "type": "string", "required": true, "description": "Document to count" }
      },
      "outputs": {
        "words": { "type": "string", "description": "Number of words" }
      }
    }
  ]
}
```

A workflow runs it with `await runJob("<extension-id>", "word-count", { documentId })`.

### Binary results

An output of `{ type: "blob", bytes }` is stored by the host and reaches the
caller as `{ type: "blob", url, mimeType, size }` — the bytes travel as bytes,
so a view can put the URL straight in an `<img src>` and let the browser cache
it. Use it for derived, disposable binaries (thumbnails, previews, conversions);
`uploadArtifact` remains the way to produce a real, permanent space upload.

```ts
await output({
  thumbnail: { type: "blob", bytes: thumb, mimeType: "image/webp", name: "thumb.webp" },
});
```

Blobs live in the job cache, so they expire (24 h) and can be evicted early — a
URL is a handout, not storage. The fetch route requires viewer access to the
space and refuses ids belonging to another one; types that could execute
same-origin (HTML, SVG) are served as downloads, never inline.

### What a job can do

There is no `require`, no `node:*` module, no filesystem and no network beyond
the globals below. A capability that is not granted does not exist, so the way
to add one is to add it to the host's capability table — not to import it.

| Capability | Purpose |
| --- | --- |
| `input`, `output()`, `log()` | Arguments, result, run log |
| `readDocument`, `writeDocument`, `createDocument`, `searchDocuments` | Space documents |
| `uploadArtifact` | Persist a file and get a permanent URL |
| `getSecret` | Space secrets |
| `fetch` | The public internet. Loopback and private ranges are refused |
| `apiFetch` | This instance's own API, authenticated as the run |
| `agentPrompt` | One agent turn, with progress streamed to the log |
| `zip`, `spreadsheet`, `hash`, `hmac` | Archive, spreadsheet and digest helpers, run natively |
| `image` | Decode, resize and re-encode images, run natively |
| `scratch`, `exec` | A private directory, and the allowlisted conversion tools |
| `jobCache` | Disk cache, isolated per job id |
| `sleep`, `setTimeout` | Timers |

`agentPrompt` runs its turn in a server-side agent session owned by the run's
user, so the conversation shows up in their chat history (behind the
"Workflows" filter). Without a `sessionId` it opens a new session; pass the
returned one to continue it:

```ts
const { sessionId, text } = await agentPrompt("Summarize yesterday's changes");
const { text: draft } = await agentPrompt("Draft a doc from that", { sessionId });
```

The agent can hand work to subagents, on the server or on one of the space's
runners, and waits for them before it answers. With the `sessionId` of a bot's
chat, the bot may instead start one in the background and answer at once; tell it
in the text to wait if the job needs the result.

A run needs a user for this: one started by nobody cannot call it.

Prefer the native helpers over bundling a library: `spreadsheet.toRows()` reads
XLSX and CSV, while `zip.read()` handles archives, without shipping a large
JavaScript parser to be run by an interpreter.

`hmac` returns bytes unless asked for `"hex"`, so a derived key can be fed
straight into the next call — which is what request signing schemes such as AWS
SigV4 need:

```ts
let key: string | Uint8Array = `AWS4${secret}`;
for (const part of [date, region, "s3", "aws4_request"]) key = await hmac("sha256", key, part);
const signature = await hmac("sha256", key, stringToSign, "hex");
```

`image` is the same native addon that produces upload thumbnails: it decodes
png, jpeg, webp and gif, fits the result inside the given box without enlarging
it, and re-encodes as webp, jpeg or png.

```ts
const thumbnail = await image.transform(bytes, { width: 320, format: "webp" });
```

`exec` accepts only `pandoc`, `htmlq` and `rsvg-convert` — never a path — and
runs without a shell, with the scratch directory as the working directory. Arguments are
confined to that directory too: an absolute path, a `..` escape or anything the
URL parser reads as a location (`file:///etc/passwd`, `smb://host/share`) is
refused, so inputs and outputs must be named relative to the working directory.

### Bundling

Jobs are evaluated as scripts, so a bundle must contain no `import` or `export`
statements — inline every dependency and let the build strip the trailing export
block (see `extensions/extensions/workflow-builder/build.ts`). Because a script
has no top-level `return`, results go through `output()`.

### Job Disk Cache

```ts
declare const jobCache: {
  get: (key: string) => Promise<{ hit: boolean; value: unknown }>;
  set: (key: string, value: unknown, options?: { ttlMs?: number }) => Promise<void>;
  delete: (key: string) => Promise<void>;
  remember: <T>(
    key: string,
    produce: () => Promise<T>,
    options?: { ttlMs?: number },
  ) => Promise<T>;
};
```

- Entries live under `DATA_DIR/job-cache`, isolated per job id.
- A `Uint8Array` is stored as the blob it is — no base64, no JSON envelope — and
  compressed unless it is already a compressed format (png, jpeg, webp, gzip,
  zip). Anything else is stored as compressed JSON.
- The cache is held under a disk budget (`VEKTOR_JOB_CACHE_MAX_BYTES`, 512 MB by
  default): expired entries go first, then the least recently read ones. A job
  still has to choose sensible TTLs, but it cannot fill the disk.
- Use `remember(...)` for cache-then-compute behavior.

```ts
const key = `thumb:${etag}`;
const thumbnail = await jobCache.remember(
  key,
  async () => image.transform(await downloadObject(key), { width: 320, format: "webp" }),
  { ttlMs: 7 * 24 * 60 * 60 * 1000 },
);
```

### Testing jobs

Job globals do not exist under `bun test`. The workflow-builder extension
preloads `test-setup.ts`, which installs equivalents backed by real libraries, so
helpers can be unit-tested directly; copy that pattern for other extensions.

## Integrations (OAuth)

OAuth providers are not built into Vektor — an extension declares them, and the
server runs the flow, stores the encrypted tokens, and proxies API calls. The
manifest describes the provider; it never contains credentials.

```json
{
  "id": "gitlab",
  "name": "GitLab",
  "version": "1.0.0",
  "entries": {},
  "integrations": [
    {
      "id": "gitlab",
      "label": "GitLab",
      "description": "Connect GitLab to work with your projects and issues.",
      "authorizationUrl": "{instance}/oauth/authorize",
      "tokenUrl": "{instance}/oauth/token",
      "userInfoUrl": "{instance}/api/v4/user",
      "scopes": ["api"],
      "defaultInstanceUrl": "https://gitlab.com",
      "apiBasePath": "/api/v4",
      "profile": { "accountId": ["id"], "username": ["username", "name"] }
    }
  ]
}
```

| Field | Required | Description |
|-------|----------|-------------|
| `id` | Yes | Provider id; lowercase alphanumeric and hyphens. Appears in every `/integrations/:provider` route |
| `label` | Yes | Shown on the settings card |
| `authorizationUrl`, `tokenUrl` | Yes | Endpoints. `{instance}` is replaced with the configured instance URL |
| `userInfoUrl` | No | Profile endpoint. Without it, `profile` is read from the token response's `id_token` claims |
| `clientId` | No | A public client id. The provider then needs no operator credentials and runs as a PKCE client without a secret |
| `redirectUri` | No | A fixed redirect for providers that only accept loopback addresses. The sign-in opens in a new tab, and the user pastes the address it lands on back into the settings card |
| `registration` | No | `{ "hostIdParam": "…" }` for providers that register a client per user: the redirect carries this instance's stable host id under that name, and the callback's `client_id` is kept and used for the exchange, refreshes and reconnects. Needs `clientId` |
| `tokenParams` | No | Extra form parameters for the token exchange and refresh |
| `manageUrl` | No | Linked from the settings card as "Manage usage" while connected |
| `ai` | No | A model API the connection pays for — see below |
| `scopes` | No | Requested scopes, unless the operator overrides them |
| `defaultInstanceUrl` | No | Used when the operator configures none — set it for a hosted-only service |
| `apiBasePath` | No | Proxied requests are confined to this path and prefixed with it |
| `authorizationParams` | No | Extra query parameters for the authorization redirect. The parameters the flow derives itself (`state`, `scope`, `redirect_uri`, the PKCE challenge, the client id) are rejected |
| `profile` | Yes | Which userinfo fields hold the account id and display name, tried in order |
| `agent` | No | `instructions` for the agent's system prompt, and a `command` naming a job in `jobs` |

Unless the manifest declares a public `clientId`, credentials come from the environment, named after the provider id: for `gitlab`,
`VEKTOR_OAUTH_GITLAB_CLIENT_ID`, `VEKTOR_OAUTH_GITLAB_CLIENT_SECRET`, and
optionally `VEKTOR_OAUTH_GITLAB_BASE_URL` and `VEKTOR_OAUTH_GITLAB_SCOPES`. A
provider whose id contains hyphens uses underscores in the variable name. Until
both id and secret are set the settings card shows the provider as unconfigured
and lists what is missing.

Set `authorizationParams` when the provider needs to be asked for a refresh
token. Google issues none without `"access_type": "offline"`, and only repeats
it on a later consent with `"prompt": "consent"` — without both, the connection
stops working an hour after it is made.

### AI models

An integration with `ai` can run the user's agent chats. Once connected, the
settings card lists the account's models from `modelsPath` (a `{ "models": [{ "slug" }] }` list); picking one runs
every agent chat of that user on it, and "Instance default" returns them to the
instance's provider. Both paths resolve against the provider origin like proxied
requests, and their usage counts against the connected account, not the space's
weekly AI budget.

```json
"ai": { "format": "openai-responses", "path": "/v1/responses", "modelsPath": "/v1/models" }
```

`openai-responses` is the only format so far. Sign in with ChatGPT is declared
this way — a public, registering client on a loopback redirect:

```json
{
  "id": "chatgpt",
  "label": "ChatGPT",
  "authorizationUrl": "https://auth.openai.com/api/accounts/authorize",
  "tokenUrl": "https://auth.openai.com/api/accounts/oauth/token",
  "clientId": "dynamic_agent_client",
  "redirectUri": "http://127.0.0.1:1455/auth/callback",
  "registration": { "hostIdParam": "ext_agent_host_id" },
  "scopes": ["openid", "profile", "email", "offline_access", "resource.invoke", "chatgpt.tokens.use.direct"],
  "authorizationParams": { "agent_name_hint": "Vektor", "resource": "https://api.openai.com/v1" },
  "tokenParams": { "resource": "https://api.openai.com/v1" },
  "defaultInstanceUrl": "https://api.openai.com",
  "apiBasePath": "/v1",
  "manageUrl": "https://chatgpt.com/settings/usage",
  "profile": { "accountId": ["sub"], "username": ["email"] },
  "ai": { "format": "openai-responses", "path": "/v1/responses", "modelsPath": "/v1/models" }
}
```

### Calling the provider from a view

The access token stays on the server, so a view reaches the provider through the
proxy. Paths are relative to `apiBasePath`, and the upstream response is relayed
with its body unparsed:

```ts
const response = await ctx.api.integrations.request(ctx.spaceId, "google", {
  path: "/users/me/calendarList",
});
if (!response.ok) throw new Error(`Calendar list failed (${response.status})`);
const { items } = JSON.parse(response.body);
```

`request` throws only when the proxy itself refuses (not connected, unknown
provider); an upstream error arrives as `ok: false` with the status.

### Agent commands

`agent.command` gives the AI agent a shell command backed by one of the
extension's jobs. The job receives `input.args` (the argument list) and
`input.provider`, and returns `stdout`, `stderr` and `exitCode` text outputs. It
reaches the provider through the integration proxy — the OAuth token stays on
the server:

```js
const response = await apiFetch(
  `/api/v1/spaces/${input.spaceId}/integrations/${input.provider}/proxy`,
  {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ method: "GET", path: "/user" }),
  },
);
```

The command is registered only for users who have that provider connected, as
are the `agent.instructions` appended to the system prompt.

### Connecting from a chat

In a bot's channel, the agent uses the accounts of the person it is answering, never those of others in the channel. When a task needs an integration they have not connected, the chat shows them a **Connect** button. It opens `/api/v1/spaces/:spaceId/integrations/:provider/start` in a new tab, which asks for a Vektor sign-in if there is none and goes on to the provider. Back in the chat, a message that the account is connected is sent in their name, and the bot continues.

If several people wrote before the bot answered, or a bot, an event or a schedule did, no personal accounts are used in that turn. Private chats get the address as a link instead of the button. A subagent on a node or other runner and the Discord bot use nobody's accounts.

Integrations with a `redirectUri` are connected under Settings → Integrations only.

## MCP servers

An extension can give the agent the tools of an MCP server that is reachable over HTTP:

```json
"mcpServers": [
  {
    "id": "tracker",
    "label": "Tracker",
    "url": "https://mcp.tracker.example/mcp",
    "headers": { "Authorization": "Bearer ${TRACKER_TOKEN}" }
  },
  {
    "id": "gitlab",
    "label": "GitLab",
    "url": "{instance}/api/v4/mcp",
    "integration": "gitlab"
  }
]
```

| Field | Required | Description |
|-------|----------|-------------|
| `id` | Yes | Lowercase alphanumeric and hyphens. The tools are named `mcp_<id>_<tool>` |
| `label` | Yes | What the server is called towards the agent |
| `url` | Yes | The server's Streamable HTTP endpoint. `{instance}` is the instance URL of `integration` |
| `integration` | No | Signs in with each person's own connection of this OAuth integration. The tools exist only where that connection may be used |
| `headers` | No | Sent with every request. `${NAME}` is replaced with the space secret of that name |

Without `integration`, everyone who can talk to the agent uses the server with the same credentials. Tokens and secrets stay on the server; neither the model nor the agent's shell sees them. If a secret is missing or the server does not answer, the agent is told so and can say what is wrong. Addresses in a private network need `VEKTOR_JOB_FETCH_ALLOW_PRIVATE=1`.

## Approvals

The agent asks before irreversible or externally visible actions with `request_approval`. A bot's channel then shows **Approve** and **Deny**, any editor can decide, and the agent waits up to 10 minutes; no answer counts as no. The agent has this tool only in bots' channels, not in private chats or in Discord.

## Discord bot

With the `discord` extension enabled and a `DISCORD_BOT_TOKEN` space secret set, the server itself connects to Discord and answers @mentions and DMs with the agent. No process outside the server and no access token is involved.

Several spaces can set the same bot token. The server then keeps one connection for that bot, and every message is answered by an agent that works across all of those spaces. It acts in each space with that space's own grants, and is told which spaces it may use. A space joins or leaves the bot by adding or removing its secret, and the server picks that up within 30 seconds.

The bot acts as its own principal, `app:discord`, not as the people writing to it. It starts with no access. A space owner grants it access in the space's members settings: add a row, set its type to **App**, pick **Discord bot**, then choose a role and what it applies to.

Nothing about a conversation is stored in Vektor. Each turn, the agent reads the channel's last 30 messages from Discord. The bot fetches a channel once, then keeps it current from Discord's live events, including edits and deletions, for its 200 most recently active channels. A reconnect clears that memory. In a server channel, those are the bot's own replies and the messages that mention it, because Discord withholds other messages' text from bots. In a DM, it reads every message. Each reply ends with a small grey line listing the tools that turn called, such as `-# search roadmap · read_document roadmap-q4 (Space A)`. That way later turns know what the bot looked at and changed, even though tool results aren't kept.

Attachments up to 12 hours old are downloaded and uploaded into the space the turn runs in. Images up to 20 MB go to the agent inline as image inputs; every other file up to 25 MB is listed with its upload path, so the agent can read it with `read_file`. Larger or older attachments are ignored.

Any bot in a space with this extension and token can also message its owner with the `direct_message` tool. That sends a Discord DM from the space's bot to the person who created the bot channel, provided they linked Discord in that space.

The Discord bot works with the space's bots like a bot in a channel does: `list_bots` and `send_bot_message` read and message their channels, and `spawn_bot` starts the ones it owns. `archive_bot` retires one, keeping its channel and history but taking no new messages, and `restore_bot` brings it back; `remove_bot` deletes it for good. A bot it spawns belongs to the app, not to the person who asked for it, so it runs on the instance's model and the space's grants; archiving or removing one works only for bots the app spawned.

## Attribution

Every audit entry records which app acted, and for whom: the agent, an MCP client, a workflow, the Discord bot, or the extension whose job ran. Activity feeds show the person with the app's badge on their avatar and "via <app>" next to their name. The app's name comes from the signed job token, so a job cannot claim to be another app. An extension job started by a person directly is credited to the extension. One started by the agent, or from Discord, keeps the app that started it.

The Discord bot credits the Vektor user who linked the message author's Discord account under Settings → Integrations. The bot only answers people who have linked their Discord account in at least one of its spaces. Anyone else gets a one-line reply telling them to link it. In a space where the author hasn't linked an account, their actions are credited to their Discord name. Linking never changes what the bot may access. It does decide who pays: if the author picked a model on a connected AI integration, such as ChatGPT, in one of the bot's spaces, their turns run on that model and count against their account. Otherwise turns run on the instance's model and count against the default space's weekly budget.
