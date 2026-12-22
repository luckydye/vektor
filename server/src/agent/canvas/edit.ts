import { aliasSummary, translateOperation } from "#agent/canvas/aliases.ts";
import { type CanvasLineResponse, CanvasLineStream } from "#agent/canvas/lineStream.ts";
import { type CanvasRenderQuery, renderCanvasPng } from "#agent/canvas/render.ts";
import type { ToolConfig } from "#agent/toolkit/config.ts";
import { uploadedImage } from "#agent/toolkit/uploads.ts";

type Rect = { x: number; y: number; w: number; h: number };

export type CanvasEditSummary = {
  applied: number;
  failed: number;
  created: string[];
  changed: string[];
  warnings: string[];
  errors: Array<{ line: number; error: string }>;
  frames: Record<string, Rect>;
  placed?: Record<string, Rect>;
  bounds?: Rect;
};

type AppliedOperation = {
  created: string[];
  changed: string[];
  warnings: string[];
  frames?: Record<string, Rect>;
  placed?: Record<string, Rect>;
  bounds?: Rect | null;
};

const messageOf = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

/** One `edit_canvas` call: sends each operation as it is added, then reports on all of them. */
export class CanvasEdit {
  private readonly stream: CanvasLineStream;
  private readonly responses: Promise<CanvasLineResponse>[] = [];

  constructor(
    private readonly config: ToolConfig,
    private readonly documentId: string,
    signal?: AbortSignal,
  ) {
    this.stream = new CanvasLineStream(config, documentId, signal);
  }

  get count(): number {
    return this.responses.length;
  }

  add(operation: unknown): void {
    const seq = this.responses.length;
    this.responses.push(
      this.stream
        .apply(translateOperation(operation, this.config.idAliases))
        .catch((error) => ({ seq, ok: false, error: messageOf(error) })),
    );
  }

  cancel(): void {
    this.stream.cancel();
  }

  async finish(check: boolean): Promise<{ ok: boolean; result: unknown }> {
    const streamError = await this.stream.finish().then(() => null, messageOf);
    const summary = aliasSummary(
      summarize(await Promise.all(this.responses), streamError),
      this.config.idAliases,
    );
    const ok = summary.failed === 0;
    if (!check || summary.changed.length === 0) {
      return { ok, result: { ok, ...summary } };
    }
    try {
      const { bytes } = await renderCanvasPng(
        this.config,
        this.documentId,
        changedArea(summary),
      );
      return {
        ok,
        result: await uploadedImage(this.config, {
          filename: `canvas-preview-${Date.now()}.png`,
          bytes,
          description: describe(summary),
          meta: { ok, ...summary },
        }),
      };
    } catch (error) {
      return { ok, result: { ok, ...summary, previewError: messageOf(error) } };
    }
  }
}

function unionRect(a: Rect | undefined, b: Rect): Rect {
  if (!a) return b;
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return {
    x,
    y,
    w: Math.max(a.x + a.w, b.x + b.w) - x,
    h: Math.max(a.y + a.h, b.y + b.h) - y,
  };
}

function summarize(
  responses: CanvasLineResponse[],
  streamError: string | null,
): CanvasEditSummary {
  const summary: CanvasEditSummary = {
    applied: 0,
    failed: 0,
    created: [],
    changed: [],
    warnings: [],
    errors: [],
    frames: {},
  };
  for (const [index, response] of responses.entries()) {
    if (!response.ok) {
      summary.errors.push({ line: index + 1, error: response.error as string });
      continue;
    }
    const applied = response as unknown as AppliedOperation;
    summary.applied++;
    summary.created.push(...applied.created);
    summary.changed.push(...applied.changed);
    summary.warnings.push(...applied.warnings);
    Object.assign(summary.frames, applied.frames);
    if (applied.placed) summary.placed = { ...summary.placed, ...applied.placed };
    if (applied.bounds) summary.bounds = unionRect(summary.bounds, applied.bounds);
  }
  if (streamError && summary.errors.length === 0) {
    summary.errors.push({ line: responses.length + 1, error: streamError });
  }
  summary.failed = summary.errors.length;
  return summary;
}

function describe({ applied, failed, warnings, errors }: CanvasEditSummary): string {
  return [
    `Canvas updated: ${applied} operation${applied === 1 ? "" : "s"} applied`,
    failed > 0 && `${failed} failed`,
    warnings.length > 0 &&
      `${warnings.length} layout warning(s): ${warnings.slice(0, 3).join("; ")}`,
    errors.length > 0 &&
      `errors: ${errors
        .slice(0, 3)
        .map(({ line, error }) => `line ${line}: ${error}`)
        .join("; ")}`,
    failed > 0
      ? "Fix the errors and warnings, then check again."
      : "Preview of the changed area follows.",
  ]
    .filter(Boolean)
    .join(". ");
}

function changedArea({ frames, bounds }: CanvasEditSummary): CanvasRenderQuery {
  const frameIds = Object.keys(frames);
  if (frameIds.length === 1) return { frame: frameIds[0] };
  if (!bounds || bounds.w <= 0 || bounds.h <= 0) return {};
  const pad = 60;
  return {
    x: Math.floor(bounds.x - pad),
    y: Math.floor(bounds.y - pad),
    w: Math.ceil(bounds.w + pad * 2),
    h: Math.ceil(bounds.h + pad * 2),
  };
}
