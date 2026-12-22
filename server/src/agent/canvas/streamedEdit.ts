import { type ToolCallStream, ToolFailure } from "@vektorapp/agent";
import { CanvasArgsParser } from "#agent/canvas/argsParser.ts";
import { CanvasEdit } from "#agent/canvas/edit.ts";
import { assertObject, expectString } from "#agent/toolkit/arguments.ts";
import type { ToolConfig } from "#agent/toolkit/config.ts";

/**
 * Carries out an `edit_canvas` call while the model is still writing it: each
 * operation is sent as soon as its JSON object closes.
 */
export class StreamedCanvasEdit implements ToolCallStream {
  private readonly parser = new CanvasArgsParser({
    onDocumentId: (documentId) => this.open(documentId),
    onOperation: (operation) => {
      if (this.edit) this.edit.add(operation);
      else this.pending.push(operation);
    },
  });
  private readonly pending: unknown[] = [];
  private edit: CanvasEdit | null = null;

  constructor(
    private readonly config: ToolConfig,
    private readonly signal?: AbortSignal,
  ) {}

  private open(documentId: string): CanvasEdit {
    this.edit = new CanvasEdit(this.config, documentId, this.signal);
    for (const operation of this.pending) this.edit.add(operation);
    return this.edit;
  }

  push(delta: string): void {
    this.parser.push(delta);
  }

  cancel(): void {
    this.edit?.cancel();
  }

  async finish(fullArguments: string): Promise<unknown> {
    const args = assertObject(JSON.parse(fullArguments || "{}"), "edit_canvas arguments");
    const operations = Array.isArray(args.operations) ? args.operations : [];
    if (operations.length === 0) {
      this.cancel();
      throw new Error("operations must be a non-empty list.");
    }
    const edit = this.edit ?? this.open(expectString(args, "documentId"));
    for (const operation of operations.slice(edit.count)) edit.add(operation);
    const { ok, result } = await edit.finish(args.check !== false);
    if (!ok) throw new ToolFailure(result);
    return result;
  }
}
