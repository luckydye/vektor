import type { Editor } from "@tiptap/core";
import type { CanvasPoint } from "#canvas-lib/geometry.ts";
import type { LaidLine, TextOrigin } from "#canvas-lib/render/textLayout.ts";

/** A place in a line where the caret can stand, `pos` being the position in the document. */
interface CaretStop {
  pos: number;
  x: number;
}

interface CaretLine {
  top: number;
  height: number;
  stops: CaretStop[];
}

interface CaretRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Where the caret can stand in a laid out text, in the order of the document. */
export function caretLines(lines: readonly LaidLine[], editor: Editor): CaretLine[] {
  const { view } = editor;
  const bounds = new Map<Text, { start: number; end: number }>();
  const position = ({ node, offset }: TextOrigin) => {
    if (!(node instanceof Text)) return view.posAtDOM(node, offset);
    let known = bounds.get(node);
    if (!known) {
      known = {
        start: view.posAtDOM(node, 0, -1),
        end: view.posAtDOM(node, node.length, 1),
      };
      bounds.set(node, known);
    }
    // The label of an atom, such as a mention, spans a single position.
    if (known.end - known.start !== node.length)
      return offset === 0 ? known.start : known.end;
    return known.start + offset;
  };
  return lines.map(({ top, height, x, chars, start }) => {
    const stops = chars.map((char) => ({ pos: position(char.from), x: char.x }));
    const last = chars.at(-1);
    if (last) stops.push({ pos: position(last.to), x: last.x + last.advance });
    else stops.push({ pos: position(start), x });
    return { top, height, stops };
  });
}

const lastStop = (line: CaretLine) => line.stops[line.stops.length - 1];

/** The line of a position; where a line wraps, the position belongs to the lower one. */
function lineOf(lines: readonly CaretLine[], pos: number): number {
  let found = 0;
  for (const [index, line] of lines.entries()) if (line.stops[0].pos <= pos) found = index;
  return found;
}

function stopAt(line: CaretLine, pos: number): CaretStop {
  return line.stops.find((stop) => stop.pos >= pos) ?? lastStop(line);
}

export function caretRect(lines: readonly CaretLine[], pos: number): CaretRect {
  const line = lines[lineOf(lines, pos)];
  return { x: stopAt(line, pos).x, y: line.top, width: 0, height: line.height };
}

export function selectionRects(
  lines: readonly CaretLine[],
  from: number,
  to: number,
): CaretRect[] {
  return lines.flatMap((line, index) => {
    const [first] = line.stops;
    const last = lastStop(line);
    if (first.pos >= to || last.pos < from) return [];
    const left = stopAt(line, from).x;
    const right = stopAt(line, to).x;
    // A selected line break shows as a sliver, so that empty lines are marked too.
    const breaks = to > last.pos && lines[index + 1]?.stops[0].pos !== last.pos;
    const width = Math.max(right - left, breaks ? line.height * 0.2 : 0);
    return width > 0 ? [{ x: left, y: line.top, width, height: line.height }] : [];
  });
}

/** The last position that still shows at the end of the line. */
function lineEnd(lines: readonly CaretLine[], index: number): CaretStop {
  const { stops } = lines[index];
  const last = stops[stops.length - 1];
  const wraps = lines[index + 1]?.stops[0].pos === last.pos;
  return wraps && stops.length > 1 ? stops[stops.length - 2] : last;
}

function nearestStop(lines: readonly CaretLine[], index: number, x: number): CaretStop {
  const end = lineEnd(lines, index);
  const { stops } = lines[index];
  return stops
    .slice(0, stops.lastIndexOf(end) + 1)
    .reduce((best, stop) => (Math.abs(stop.x - x) < Math.abs(best.x - x) ? stop : best));
}

export function positionAt(lines: readonly CaretLine[], point: CanvasPoint): number {
  const distance = ({ top, height }: CaretLine) =>
    Math.max(top - point.y, point.y - top - height, 0);
  let nearest = 0;
  for (const [index, line] of lines.entries())
    if (distance(line) < distance(lines[nearest])) nearest = index;
  return nearestStop(lines, nearest, point.x).pos;
}

/** Where a key moves the caret, for keys whose effect depends on how the lines break. */
export function movedCaret(
  lines: readonly CaretLine[],
  event: KeyboardEvent,
  head: number,
  /** The horizontal place that moving up and down keeps to. */
  goal: number,
): { pos: number; vertical: boolean } | null {
  if (event.altKey || event.ctrlKey || event.isComposing) return null;
  const index = lineOf(lines, head);
  const { key, metaKey } = event;
  if (key === "Home" || (metaKey && key === "ArrowLeft"))
    return { pos: lines[index].stops[0].pos, vertical: false };
  if (key === "End" || (metaKey && key === "ArrowRight"))
    return { pos: lineEnd(lines, index).pos, vertical: false };
  if (metaKey || (key !== "ArrowUp" && key !== "ArrowDown")) return null;
  const next = index + (key === "ArrowUp" ? -1 : 1);
  if (next < 0) return { pos: lines[0].stops[0].pos, vertical: false };
  if (next >= lines.length)
    return { pos: lastStop(lines[lines.length - 1]).pos, vertical: false };
  return { pos: nearestStop(lines, next, goal).pos, vertical: true };
}

export function wordAt(editor: Editor, pos: number): { from: number; to: number } {
  const at = editor.state.doc.resolve(pos);
  const text = at.parent.textBetween(0, at.parent.content.size, undefined, "\ufffc");
  for (const { 0: part, index } of text.matchAll(/[\p{L}\p{N}_]+|\s+|[^\p{L}\p{N}_\s]+/gu)) {
    if (index + part.length > at.parentOffset || index + part.length === text.length)
      return { from: at.start() + index, to: at.start() + index + part.length };
  }
  return { from: pos, to: pos };
}

export function paragraphAt(editor: Editor, pos: number): { from: number; to: number } {
  const at = editor.state.doc.resolve(pos);
  return { from: at.start(), to: at.end() };
}
