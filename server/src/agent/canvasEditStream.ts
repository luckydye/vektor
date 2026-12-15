import { CanvasArgsParser } from "#agent/canvasArgs.ts";
import {
  type CanvasEditSummary,
  type CanvasLineResponse,
  CanvasLineStream,
  presentCanvasEdit,
  translateCanvasOperation,
  type VektorMcpConfig,
} from "#agent/tools.ts";

type Rect = { x: number; y: number; w: number; h: number };

function unionRect(a: Rect | null, b: Rect): Rect {
  if (!a) return { ...b };
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return {
    x,
    y,
    w: Math.max(a.x + a.w, b.x + b.w) - x,
    h: Math.max(a.y + a.h, b.y + b.h) - y,
  };
}

/**
 * Intercepts a streamed `edit_canvas` tool call. Complete operations are sent
 * to the canvas line endpoint as soon as their JSON object closes, so the
 * canvas changes while the model is still writing the response.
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

  get started(): boolean {
    return this.sent > 0;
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

  /**
   * Closes the line stream and returns the tool result. Returns null when no
   * operation was streamed (for example a provider that does not stream tool
   * arguments), so the caller can fall back to the normal batch tool call.
   */
  async finalize(
    fullArguments: string,
  ): Promise<{ result: unknown; isError: boolean } | null> {
    this.parser.finish();
    let parsed: Record<string, unknown> | null = null;
    try {
      const value = JSON.parse(fullArguments || "{}") as unknown;
      if (value && typeof value === "object" && !Array.isArray(value)) {
        parsed = value as Record<string, unknown>;
      }
    } catch {}

    if (!this.documentId && typeof parsed?.documentId === "string") {
      this.documentId = parsed.documentId;
      this.flushPending();
    }
    if (!this.lineStream) return null;

    const fullOperations = Array.isArray(parsed?.operations) ? parsed.operations : [];
    if (this.documentId && fullOperations.length > this.sent) {
      for (let index = this.sent; index < fullOperations.length; index++) {
        this.send(translateCanvasOperation(fullOperations[index], this.config.idAliases));
      }
    }

    let streamError: unknown = null;
    let lineResults: (CanvasLineResponse | undefined)[] = this.lineStream.results();
    try {
      lineResults = await this.lineStream.finish();
    } catch (error) {
      streamError = error;
      lineResults = this.lineStream.results();
    }
    const settled = await Promise.allSettled(this.sentPromises);

    const created: string[] = [];
    const changed: string[] = [];
    const warnings: string[] = [];
    const errors: Array<{ line: number; error: string }> = [];
    const frames: Record<string, Rect> = {};
    const placed: Record<string, Rect> = {};
    let bounds: Rect | null = null;
    let applied = 0;

    for (let index = 0; index < this.sent; index++) {
      let response = lineResults[index];
      if (!response) {
        const outcome = settled[index];
        if (outcome?.status === "fulfilled") response = outcome.value;
        else if (outcome?.status === "rejected") {
          errors.push({
            line: index + 1,
            error:
              outcome.reason instanceof Error
                ? outcome.reason.message
                : String(outcome.reason),
          });
          continue;
        }
      }
      if (!response) {
        errors.push({ line: index + 1, error: "No result returned for this operation" });
        continue;
      }
      if (!response.ok) {
        errors.push({ line: index + 1, error: response.error });
        continue;
      }
      applied++;
      const value = response as Record<string, unknown>;
      if (Array.isArray(value.created))
        for (const id of value.created) created.push(String(id));
      if (Array.isArray(value.changed))
        for (const id of value.changed) changed.push(String(id));
      if (Array.isArray(value.warnings))
        for (const warning of value.warnings) warnings.push(String(warning));
      if (value.frames && typeof value.frames === "object") {
        for (const [id, rect] of Object.entries(value.frames as Record<string, Rect>)) {
          frames[id] = rect;
        }
      }
      if (value.placed && typeof value.placed === "object") {
        for (const [id, rect] of Object.entries(value.placed as Record<string, Rect>)) {
          placed[id] = rect;
        }
      }
      if (value.bounds && typeof value.bounds === "object") {
        bounds = unionRect(bounds, value.bounds as Rect);
      }
    }
    if (streamError && errors.length === 0) {
      errors.push({
        line: this.sent + 1,
        error: streamError instanceof Error ? streamError.message : String(streamError),
      });
    }

    const summary: CanvasEditSummary = {
      applied,
      failed: errors.length,
      created,
      changed,
      warnings,
      errors,
      frames,
      ...(Object.keys(placed).length > 0 ? { placed } : {}),
      ...(bounds ? { bounds } : {}),
    };
    const check = parsed?.check !== false;
    const documentId = this.documentId;
    const result = documentId
      ? await presentCanvasEdit(this.config, documentId, summary, check)
      : { ok: errors.length === 0, ...summary };
    return { result, isError: errors.length > 0 };
  }
}
