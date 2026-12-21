import { applyCanvasOperations, CanvasEditError } from "@vektorapp/canvas/server";
import { Permission } from "#acl/permissions.ts";
import { forbiddenResponse, withApiErrorHandling } from "#api/http.ts";
import { canvasRequest } from "#api/routes/spaces/document-canvas.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";
import { documentIsReadonly } from "#documents/types.ts";
import { appLogger } from "#observability/logger.ts";
import { writeCanvasSnapshot } from "#realtime/canvasEdits.ts";
import { canvasRoom, waitForCanvasFlush } from "#realtime/canvasRooms.ts";
import { showAgentOnCanvas } from "#realtime/yjsRooms.ts";

function normalizeSpaceUploadSrc(operation: unknown, spaceId: string): unknown {
  if (!operation || typeof operation !== "object" || Array.isArray(operation)) {
    return operation;
  }
  const op = operation as Record<string, unknown>;
  if (typeof op.src !== "string" || !/^https?:\/\//i.test(op.src)) {
    return operation;
  }
  try {
    const parsed = new URL(op.src);
    if (parsed.pathname.startsWith(`/api/v1/spaces/${spaceId}/uploads/`)) {
      return { ...op, src: `${parsed.pathname}${parsed.search}` };
    }
  } catch {
    // leave invalid URLs to downstream validation
  }
  return operation;
}

/**
 * Stream operations onto a canvas
 *
 * Each line of the body is `{ "seq": number, "operation": { ... } }`, applied and broadcast as it arrives.
 * The response streams one `{ "seq", "ok", ... }` line per operation.
 *
 * @tag Documents
 * @jobToken
 * @body binary
 * @media application/x-ndjson
 */
export const POST: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const { spaceId, id, document, snapshot, auth } = await canvasRequest(
      context,
      Permission.EDITOR,
    );
    if (documentIsReadonly(document))
      throw forbiddenResponse("Cannot edit readonly document");
    const body = context.req.raw.body;
    if (!body) throw new Error("Expected a request body");
    let state = await snapshot();
    const source = auth.type === "job" ? "ai" : "user";
    const encoder = new TextEncoder();
    let cancelled = false;

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const send = (payload: unknown) => {
          if (cancelled) return;
          try {
            controller.enqueue(encoder.encode(`${JSON.stringify(payload)}\n`));
          } catch {
            cancelled = true;
          }
        };
        send({ event: "open" });

        const run = async () => {
          const reader = body.getReader();
          const decoder = new TextDecoder();
          let buffer = "";
          let fallbackSeq = 0;
          let wrote = false;
          let flushNeeded = false;

          const handleLine = async (raw: string) => {
            const line = raw.trim();
            if (!line) return;
            const nextSeq = fallbackSeq++;
            let parsed: Record<string, unknown>;
            try {
              const value = JSON.parse(line) as unknown;
              if (!value || typeof value !== "object" || Array.isArray(value)) {
                send({ seq: nextSeq, ok: false, error: "Each line must be an object" });
                return;
              }
              parsed = value as Record<string, unknown>;
            } catch (error) {
              send({
                seq: nextSeq,
                ok: false,
                error: `Invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
              });
              return;
            }
            const lineSeq = typeof parsed.seq === "number" ? parsed.seq : nextSeq;
            const operation = normalizeSpaceUploadSrc(
              "operation" in parsed ? parsed.operation : parsed,
              spaceId,
            );
            const previous = state;
            try {
              const edited = await applyCanvasOperations(state, [operation]);
              state = edited.snapshot;
              const changed = await writeCanvasSnapshot(
                context.var.platform,
                spaceId,
                id,
                edited.snapshot,
                { source, flush: false },
              );
              flushNeeded ||= changed.length > 0;
              if (changed.length > 0) {
                wrote = true;
                showAgentOnCanvas(
                  context.var.platform,
                  spaceId,
                  id,
                  edited.snapshot.shapes.filter((shape) =>
                    changed.includes(String(shape.id)),
                  ),
                );
              }
              send({
                seq: lineSeq,
                ok: true,
                ...edited.result,
                changed,
              });
            } catch (error) {
              state = previous;
              if (!(error instanceof CanvasEditError)) {
                appLogger.warn("Failed to apply streamed canvas operation", {
                  error,
                  spaceId,
                  documentId: id,
                });
              }
              send({
                seq: lineSeq,
                ok: false,
                error: error instanceof Error ? error.message : String(error),
              });
            }
          };

          try {
            while (true) {
              const { done, value } = await reader.read();
              if (done) {
                buffer += decoder.decode();
                break;
              }
              buffer += decoder.decode(value, { stream: true });
              let newline = buffer.indexOf("\n");
              while (newline >= 0) {
                const line = buffer.slice(0, newline);
                buffer = buffer.slice(newline + 1);
                await handleLine(line);
                newline = buffer.indexOf("\n");
              }
            }
            if (buffer.trim()) await handleLine(buffer);
            if (flushNeeded) {
              await waitForCanvasFlush(context.var.platform, canvasRoom(spaceId, id), 0);
            }
            send({ event: "done", applied: wrote });
          } catch (error) {
            if (!cancelled) {
              appLogger.warn("Canvas line stream failed", {
                error,
                spaceId,
                documentId: id,
              });
              send({
                event: "error",
                error: error instanceof Error ? error.message : String(error),
              });
            }
            if (flushNeeded) {
              await waitForCanvasFlush(
                context.var.platform,
                canvasRoom(spaceId, id),
                0,
              ).catch(() => undefined);
            }
          } finally {
            try {
              reader.releaseLock();
            } catch {}
            if (!cancelled) {
              try {
                controller.close();
              } catch {}
            }
          }
        };
        void run();
      },
      cancel() {
        cancelled = true;
      },
    });

    return new Response(stream, {
      headers: {
        "Content-Type": "application/x-ndjson",
        "Cache-Control": "no-store",
      },
    });
  }, "Failed to edit canvas");
