import { CanvasArgsParser } from "#agent/canvasArgs.ts";
import {
  type CanvasLineResponse,
  CanvasLineStream,
  presentCanvasEdit,
  summarizeCanvasLineResults,
  translateCanvasOperation,
  type VektorMcpConfig,
} from "#agent/tools.ts";

/**
 * Runs an `edit_canvas` tool call through the canvas line stream. When the
 * model streams tool arguments, complete operations are sent as soon as their
 * JSON object closes. When the provider returns the full arguments at once,
 * finalize parses them and sends every operation through the same line stream.
 */
export class StreamedCanvasEdit {
  private readonly parser: CanvasArgsParser;
  private documentId: string | null = null;
  private pending: unknown[] = [];
  private lineStream: CanvasLineStream | null = null;
  private readonly sentPromises: Promise<CanvasLineResponse>[] = [];
  private sent = 0;

  constructor(
    private readonly config: VektorMcpConfig,
    private readonly signal?: AbortSignal,
  ) {
    this.parser = new CanvasArgsParser({
      onDocumentId: (documentId) => {
        this.documentId = documentId;
        this.flushPending();
      },
      onOperation: (operation) => {
        const translated = translateCanvasOperation(operation, config.idAliases);
        if (this.documentId) this.send(translated);
        else this.pending.push(translated);
      },
    });
  }

  push(delta: string): void {
    this.parser.push(delta);
  }

  cancel(): void {
    this.lineStream?.cancel();
  }

  private flushPending(): void {
    if (!this.documentId || this.pending.length === 0) return;
    const queued = this.pending;
    this.pending = [];
    for (const operation of queued) this.send(operation);
  }

  private send(operation: unknown): void {
    if (!this.documentId) return;
    if (!this.lineStream) {
      this.lineStream = new CanvasLineStream(this.config, this.documentId, this.signal);
    }
    this.sent++;
    this.sentPromises.push(this.lineStream.apply(operation));
  }

  async finalize(fullArguments: string): Promise<{ result: unknown; isError: boolean }> {
    this.parser.finish();
    let parsed: Record<string, unknown> | null = null;
    try {
      const value = JSON.parse(fullArguments || "{}") as unknown;
      if (value && typeof value === "object" && !Array.isArray(value)) {
        parsed = value as Record<string, unknown>;
      }
    } catch {}
    if (!parsed) {
      throw new Error("edit_canvas arguments must be a JSON object.");
    }

    if (!this.documentId && typeof parsed.documentId === "string") {
      this.documentId = parsed.documentId;
      this.flushPending();
    }
    if (!this.documentId) throw new Error("edit_canvas requires documentId.");
    const fullOperations = Array.isArray(parsed.operations) ? parsed.operations : [];
    if (fullOperations.length > this.sent) {
      for (let index = this.sent; index < fullOperations.length; index++) {
        this.send(translateCanvasOperation(fullOperations[index], this.config.idAliases));
      }
    }
    const lineStream = this.lineStream;
    if (!lineStream) {
      throw new Error("operations must be a non-empty list.");
    }

    let streamError: unknown = null;
    let lineResults: (CanvasLineResponse | undefined)[] = lineStream.results();
    try {
      lineResults = await lineStream.finish();
    } catch (error) {
      streamError = error;
      lineResults = lineStream.results();
    }
    const settled = await Promise.allSettled(this.sentPromises);
    const rejections = settled.map((outcome) =>
      outcome.status === "rejected" ? outcome.reason : undefined,
    );
    const summary = summarizeCanvasLineResults(lineResults, this.sent, {
      streamError,
      rejections,
    });
    const result = await presentCanvasEdit(
      this.config,
      this.documentId,
      summary,
      parsed.check !== false,
    );
    return { result, isError: summary.failed > 0 };
  }
}
