# Canvas agent protocol

How an AI request becomes a change on a canvas, and how the protocol is kept
fast and inspectable.

## Flow

1. The agent reads the canvas with `read_canvas` (`GET
   /documents/:id/canvas`). Elements are returned with **flat fields** in the
   same vocabulary that edits use (`x`, `y`, `w`, `h`, `text`, `fill`, `stroke`,
   `strokeWidth`, `fontSize`, `from`, `to`, `label`, ...). Ink strokes expose
   `stroke`, `strokeWidth`, `opacity` and `pointCount` instead of dumping all
   points.
2. The agent calls `edit_canvas` with an `operations` array.
3. While the model writes that array, `CanvasArgsParser`
   (`server/src/agent/canvas/argsParser.ts`) extracts each complete operation object as
   soon as its closing brace arrives. `StreamedCanvasEdit`
   (`server/src/agent/canvas/streamedEdit.ts`) sends it to the canvas line endpoint
   immediately.
4. `POST /documents/:id/canvas/lines` (`server/src/api/routes/spaces/document-canvas-lines.ts`)
   is an NDJSON duplex stream:
   - request line: `{ "seq": N, "operation": { ... } }`
   - response line: `{ "seq": N, "ok": true, ...result }` or
     `{ "seq": N, "ok": false, "error": "..." }`
   - the server applies each operation in order to one in-memory snapshot,
     writes only that diff to the canvas room (`flush: false`, so clients see it
     immediately through the realtime broadcast), and flushes once when the
     request stream ends.
5. Each operation is independent: a failed operation reports its line number
   and does not undo earlier streamed operations. The final tool result includes
   per-line errors, warnings, created/changed ids and a bounding box of touched
   elements.
6. By default `edit_canvas` also renders a PNG preview of the changed area (or
   touched frame/slide) and returns it as an image tool result, so the model can
   check its work in the same turn without an extra round-trip. `view_canvas`
   remains available for closer views. Set `check: false` to skip the preview
   for intermediate bulk edits.

Providers stream `token` deltas today; the model layer also forwards
`onToolCallDelta` (`server/src/ai/*`) so tool arguments are available
as they are generated. Providers that do not stream tool arguments deliver the
full arguments at the end of the turn; they are parsed and sent through the
same line stream. `edit_canvas` has one transport and one result path.

Canvas edits from agent/job-token callers through `edit_document` or
`write_document` updates are rejected; those tools can still create a new empty
canvas and edit ordinary documents.

## Operation vocabulary

- `add` — create a shape, text, frame/slide, image, arrow/line, or ink
  (`type: "ink"` with `points`). `in` names a frame/slide and makes coordinates
  relative to its top-left. `type: "page"` shows live HTML, either from a
  repository (`documentId`, `path`, and a `commit` to pin or `null` to follow the
  latest) or from an uploaded `.html` file (`src`).
- `patch` / `update` — change flat fields on `id` / `ids`. Stored
  `frame`/`style`/`data` props are still accepted as `props` (or top-level) for
  advanced edits. Line fields (`from`, `to`, `via`, `label`, ...), frame titles,
  path points and slide title boxes map to their stored representation instead
  of being written to the wrong key.
- `delete`, `front`, `back`, `align`, `distribute`.
- `diagram`, `chart` — deterministic layout operations; reusing the same `id`
  replaces the generated group.

## Validation and diagnostics

`applyCanvasOperations` validates types, colours, enums and field names before
writing. `checkLayout` returns warnings for overflowing text, short/covered
arrows, labels outside frames and unintended overlaps (skipping parts of the
same generated group), plus the union bounds of touched elements used for the
preview.
