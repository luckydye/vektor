import * as Y from "yjs";
import { fragmentToNodes } from "#documents/schema/yDecode.ts";
import { docNodesToY } from "#documents/schema/yEncode.ts";
import type { DocNode } from "#documents/schema/specs.ts";

function blocksOf(update: Uint8Array): DocNode[] {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, update);
  return fragmentToNodes(doc.getXmlFragment("default"));
}

/** For every item of `from`, its index in `to` along a longest common subsequence, or -1. */
function matching(from: string[], to: string[]): Int32Array {
  const width = to.length + 1;
  const lengths = new Uint32Array((from.length + 1) * width);
  for (let i = from.length - 1; i >= 0; i--) {
    for (let j = to.length - 1; j >= 0; j--) {
      lengths[i * width + j] =
        from[i] === to[j]
          ? lengths[(i + 1) * width + j + 1] + 1
          : Math.max(lengths[(i + 1) * width + j], lengths[i * width + j + 1]);
    }
  }
  const result = new Int32Array(from.length).fill(-1);
  let i = 0;
  let j = 0;
  while (i < from.length && j < to.length) {
    if (from[i] === to[j]) result[i++] = j++;
    else if (lengths[(i + 1) * width + j] >= lengths[i * width + j + 1]) i++;
    else j++;
  }
  return result;
}

function same(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((key, index) => key === b[index]);
}

/**
 * Replays the block-level changes from `base` to `mine` onto `target`, which
 * has moved on independently (a new server generation). Blocks only one side
 * changed take that side; blocks both sides changed differently take `mine`.
 */
export function mergeBlocks(target: Y.Doc, base: Uint8Array, mine: Uint8Array): void {
  const fragment = target.getXmlFragment("default");
  const mineBlocks = blocksOf(mine);
  const baseKeys = blocksOf(base).map((node) => JSON.stringify(node));
  const mineKeys = mineBlocks.map((node) => JSON.stringify(node));
  const theirKeys = fragmentToNodes(fragment).map((node) => JSON.stringify(node));
  const toMine = matching(baseKeys, mineKeys);
  const toTheirs = matching(baseKeys, theirKeys);

  const edits: { from: number; to: number; nodes: DocNode[] }[] = [];
  let i = 0;
  let a = 0;
  let b = 0;
  while (true) {
    while (i < baseKeys.length && toMine[i] === a && toTheirs[i] === b) {
      i++;
      a++;
      b++;
    }
    if (i >= baseKeys.length && a >= mineKeys.length && b >= theirKeys.length) break;
    let j = i;
    while (j < baseKeys.length && (toMine[j] < 0 || toTheirs[j] < 0)) j++;
    const a1 = j < baseKeys.length ? toMine[j] : mineKeys.length;
    const b1 = j < baseKeys.length ? toTheirs[j] : theirKeys.length;
    const baseChunk = baseKeys.slice(i, j);
    const mineChunk = mineKeys.slice(a, a1);
    const theirChunk = theirKeys.slice(b, b1);
    if (!same(mineChunk, baseChunk) && !same(mineChunk, theirChunk)) {
      edits.push({ from: b, to: b1, nodes: mineBlocks.slice(a, a1) });
    }
    i = j;
    a = a1;
    b = b1;
  }

  if (edits.length === 0) return;
  target.transact(() => {
    for (const edit of edits.reverse()) {
      if (edit.to > edit.from) fragment.delete(edit.from, edit.to - edit.from);
      if (edit.nodes.length > 0) fragment.insert(edit.from, docNodesToY(edit.nodes));
    }
  });
}
