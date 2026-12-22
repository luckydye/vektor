import { canvasWorkingSet } from "#realtime/canvasStore.ts";
import { canvasRoom, submitCanvasOps, waitForCanvasFlush } from "./canvasRooms.ts";

export async function writeCanvasSnapshot(
  spaceId: string,
  documentId: string,
  next: { shapes?: unknown; strokes?: unknown },
  options: { source?: "user" | "ai"; flush?: boolean } = {},
): Promise<string[]> {
  const canvas = await canvasWorkingSet(spaceId, documentId);
  const { ids, records } = await canvas.diff(next);
  if (records.length === 0) return [];

  const room = canvasRoom(spaceId, documentId);
  const submitted = await submitCanvasOps(room, {
    epoch: null,
    opId: `server-${crypto.randomUUID()}`,
    records,
    source: options.source ?? "user",
  });
  if (!submitted) throw new Error("The canvas was replaced while it was being edited");
  if (submitted.dropped > 0)
    throw new Error(
      `The canvas rejected ${submitted.dropped} of ${records.length} records`,
    );
  if (options.flush !== false) await waitForCanvasFlush(room, submitted.seq);
  return ids;
}
