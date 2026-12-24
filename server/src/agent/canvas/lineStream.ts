import { apiHeaders, assertApiResponse, spacePath } from "#agent/toolkit/api.ts";
import type { ToolConfig } from "#agent/toolkit/config.ts";

export type CanvasLineResponse =
  | { seq: number; ok: true; [key: string]: unknown }
  | { seq: number; ok: false; error: string };

type StreamLine =
  | { event: "open" }
  | { event: "done" }
  | { event: "error"; error: string }
  | (CanvasLineResponse & { event?: undefined });

/** Applies operations to a canvas one by one over a single request, each answered as it lands. */
export class CanvasLineStream {
  private controller!: ReadableStreamDefaultController<Uint8Array>;
  private readonly encoder = new TextEncoder();
  private readonly opened = Promise.withResolvers<void>();
  private readonly done = Promise.withResolvers<void>();
  private readonly waiting = new Map<number, PromiseWithResolvers<CanvasLineResponse>>();
  private seq = 0;
  private sendQueue: Promise<void>;
  private failed: Error | null = null;
  private closed = false;
  private finished = false;

  constructor(config: ToolConfig, documentId: string, signal?: AbortSignal) {
    this.opened.promise.catch(() => {});
    this.done.promise.catch(() => {});
    this.sendQueue = this.opened.promise;
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => {
        this.controller = controller;
      },
    });
    const path = spacePath(
      config,
      `/documents/${encodeURIComponent(documentId)}/canvas/lines`,
    );
    void config
      .fetchApi(new URL(path, config.apiUrl), {
        method: "POST",
        headers: apiHeaders(config, {
          "Content-Type": "application/x-ndjson",
          Accept: "application/x-ndjson",
        }),
        body,
        duplex: "half",
        signal,
      } as RequestInit & { duplex: "half" })
      .then(assertApiResponse)
      .then((response) => this.read(response))
      .catch((error) => this.fail(error));
  }

  private fail(error: unknown): void {
    if (this.failed) return;
    this.failed = error instanceof Error ? error : new Error(String(error));
    this.opened.reject(this.failed);
    this.done.reject(this.failed);
    for (const { reject } of this.waiting.values()) reject(this.failed);
    this.waiting.clear();
    if (this.closed) return;
    this.closed = true;
    this.controller.error(this.failed);
  }

  private async read(response: Response): Promise<void> {
    if (!response.body) throw new Error("The canvas edit stream has no body");
    const decoder = new TextDecoder();
    let buffer = "";
    for await (const chunk of response.body) {
      const lines = (buffer + decoder.decode(chunk, { stream: true })).split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) this.receive(JSON.parse(line) as StreamLine);
    }
    if (!this.finished) {
      throw new Error("Canvas edit stream ended before the final done event");
    }
  }

  private receive(line: StreamLine): void {
    if (line.event === "open") {
      this.opened.resolve();
    } else if (line.event === "error") {
      throw new Error(line.error);
    } else if (line.event === "done") {
      this.finished = true;
      for (const { reject } of this.waiting.values()) {
        reject(new Error("No result returned for this operation"));
      }
      this.waiting.clear();
      this.done.resolve();
    } else {
      this.waiting.get(line.seq)?.resolve(line);
      this.waiting.delete(line.seq);
    }
  }

  apply(operation: unknown): Promise<CanvasLineResponse> {
    if (this.failed) return Promise.reject(this.failed);
    const seq = this.seq++;
    const response = Promise.withResolvers<CanvasLineResponse>();
    this.waiting.set(seq, response);
    this.sendQueue = this.sendQueue.then(() => {
      if (this.closed) return;
      this.controller.enqueue(
        this.encoder.encode(`${JSON.stringify({ seq, operation })}\n`),
      );
    });
    this.sendQueue.catch(() => {});
    return response.promise;
  }

  cancel(): void {
    this.fail(new Error("Canvas edit stream cancelled"));
  }

  /** Resolves once the server has applied and stored everything that was sent. */
  async finish(): Promise<void> {
    await this.sendQueue;
    if (!this.closed) {
      this.closed = true;
      this.controller.close();
    }
    await this.done.promise;
  }
}
