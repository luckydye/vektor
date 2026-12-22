import { CANVAS_OPERATION_SCHEMA } from "@vektorapp/canvas/server";
import { CanvasEdit } from "#agent/canvas/edit.ts";
import { StreamedCanvasEdit } from "#agent/canvas/streamedEdit.ts";
import { expectString } from "#agent/toolkit/arguments.ts";
import type { VektorTool } from "#agent/toolkit/tool.ts";

export const editCanvas: VektorTool = {
  name: "edit_canvas",
  description:
    "Edit canvas elements with operations applied in order as each operation streams in from your response. " +
    "Each operation is independent: a failing one returns its line error and does not undo earlier operations. " +
    'add creates a shape/text/frame/slide/image/arrow/line or ink (type "ink" with points); patch/update change fields on id/ids using the same flat fields read_canvas returns; ' +
    'type "page" shows live HTML: documentId (a repository) with commit null to follow the latest version, or a commit to pin one; ' +
    "add one page per commit, side by side, to compare versions. " +
    "delete removes ids; front/back reorder; align/distribute arrange elements; diagram/chart lay out generated content. " +
    "Returns {applied, failed, created, warnings, frames, placed, bounds, changed, errors} and by default a rendered preview image of the changed area so you can check your work. " +
    "Fix every error and warning, then look with view_canvas if you need another view.",
  inputSchema: {
    type: "object",
    properties: {
      documentId: { type: "string" },
      operations: { type: "array", items: CANVAS_OPERATION_SCHEMA },
      check: {
        type: "boolean",
        description:
          "Render a preview image of the changed area in the result (default true). Set false only for intermediate bulk edits.",
      },
    },
    required: ["documentId", "operations"],
  },
  stream: (config, signal) => new StreamedCanvasEdit(config, signal),
  async run(args, config) {
    const documentId = expectString(args, "documentId");
    const { operations } = args;
    if (!Array.isArray(operations)) throw new Error("operations must be a list.");
    if (operations.length === 0) {
      if (!config.idAliases) throw new Error("operations must be a non-empty list.");
      return {
        applied: 0,
        failed: 0,
        created: [],
        changed: [],
        warnings: ["The comment produced no canvas operation."],
        errors: [],
        frames: {},
      };
    }
    const edit = new CanvasEdit(config, documentId);
    for (const operation of operations) edit.add(operation);
    return (await edit.finish(args.check !== false)).result;
  },
};
