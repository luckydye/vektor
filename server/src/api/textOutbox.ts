import * as Y from "yjs";
import type { Outbox, OutboxEntry, OutboxOwner } from "#api/Outbox.ts";
import { setPendingEdits } from "#api/syncStatus.ts";
import { mergeBlocks } from "#documents/blockMerge.ts";

type TextEntry = Extract<OutboxEntry, { kind: "text" }>;

const WRITE_INTERVAL_MS = 250;

export type TextSnapshot = Pick<TextEntry, "generation" | "base" | "mine" | "clients">;

export type TextTracker = ReturnType<typeof trackText>;

/**
 * Keeps a document's unsaved local Yjs changes in the outbox until the server
 * reports a persisted state vector that covers them.
 */
export function trackText(options: {
  outbox: Outbox;
  spaceId: string;
  documentId: string;
  ydoc: Y.Doc;
  owner: Promise<OutboxOwner>;
}) {
  const { outbox, spaceId, documentId, ydoc } = options;
  const own = new Set([ydoc.clientID]);
  let persisted = new Map<number, number>();
  let generation: string | null = null;
  let base: Uint8Array | null = null;
  let writing: Promise<void> | null = null;
  let dirty = false;
  let disposed = false;

  function pending(): boolean {
    const clocks = Y.decodeStateVector(Y.encodeStateVector(ydoc));
    for (const client of own) {
      if ((clocks.get(client) ?? 0) > (persisted.get(client) ?? 0)) return true;
    }
    return false;
  }

  function snapshot(): TextSnapshot | null {
    if (generation === null || base === null || !pending()) return null;
    return { generation, base, mine: Y.encodeStateAsUpdate(ydoc), clients: [...own] };
  }

  async function write(): Promise<void> {
    const owner = await options.owner;
    while (dirty) {
      dirty = false;
      const current = snapshot();
      setPendingEdits(ydoc, spaceId, documentId, current !== null);
      if (current) {
        await outbox.put({
          spaceId,
          documentId,
          owner: owner.id,
          id: "text",
          kind: "text",
          ...current,
        });
      } else {
        await outbox.remove({ spaceId, documentId, owner: owner.id, id: "text" });
      }
      if (dirty) await pause();
    }
  }

  /** Spaces out full-state writes while typing; leaving the page writes at once. */
  function pause(): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        window.removeEventListener("pagehide", done);
        document.removeEventListener("visibilitychange", done);
        resolve();
      };
      const timer = setTimeout(done, WRITE_INTERVAL_MS);
      window.addEventListener("pagehide", done);
      document.addEventListener("visibilitychange", done);
    });
  }

  function schedule(): Promise<void> {
    if (disposed) return writing ?? Promise.resolve();
    dirty = true;
    writing ??= write().finally(() => {
      writing = null;
    });
    return writing;
  }

  /** The server confirmed the room state; local edits from now on are relative to it. */
  function joined(next: string, persistedVector: Uint8Array): void {
    if (generation !== null && generation !== next) {
      throw new Error("A tracked document cannot change generation");
    }
    generation = next;
    persisted = Y.decodeStateVector(persistedVector);
    base ??= Y.encodeStateAsUpdate(ydoc);
    void schedule();
  }

  function stored(next: string, persistedVector: Uint8Array): void {
    if (next !== generation) return;
    persisted = Y.decodeStateVector(persistedVector);
    if (!pending()) base = Y.encodeStateAsUpdate(ydoc);
    void schedule();
  }

  function changed(): void {
    if (disposed) return;
    setPendingEdits(ydoc, spaceId, documentId, true);
    if (generation !== null) void schedule();
  }

  /**
   * Brings in edits that never reached the server: an exact Yjs merge when
   * they were made against the current room, a block merge otherwise.
   */
  async function restore(snapshots: TextSnapshot[]): Promise<void> {
    for (const entry of snapshots) {
      if (entry.generation === generation) {
        for (const client of entry.clients) own.add(client);
        Y.applyUpdate(ydoc, entry.mine);
      } else {
        mergeBlocks(ydoc, entry.base, entry.mine);
      }
    }
    if (snapshots.length > 0) await schedule();
  }

  /** Takes over the outbox entries of this document left behind by closed tabs. */
  async function adopt(): Promise<void> {
    const adopted = await outbox.adopt(spaceId, documentId);
    const entries = adopted.flatMap(({ entries }) =>
      entries.filter((entry): entry is TextEntry => entry.kind === "text"),
    );
    try {
      await restore(entries);
      for (const entry of entries) await outbox.remove(entry);
    } finally {
      for (const { owner } of adopted) owner.release();
    }
  }

  /**
   * Stops tracking; the stored entry stays for whoever adopts it. A reset
   * hands the owner to the next tracker instead of releasing it.
   */
  async function dispose(release: boolean): Promise<void> {
    disposed = true;
    await writing;
    setPendingEdits(ydoc, spaceId, documentId, false);
    if (release) (await options.owner).release();
  }

  return { joined, stored, changed, snapshot, restore, adopt, dispose, pending };
}
