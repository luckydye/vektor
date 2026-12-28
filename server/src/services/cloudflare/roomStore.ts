import type { SqlStorage } from "@cloudflare/workers-types";
import type { KeptRoom, RoomStore } from "#realtime/roomStore.ts";

/** A row holds up to 2 MB. */
const PART_BYTES = 1_900_000;
const KEEP_MS = 24 * 60 * 60 * 1000;

type Row = { generation: string; marker: string; state: ArrayBuffer };

/** Rooms in the object's own database, next to the tables of the core. */
export class ObjectRoomStore implements RoomStore {
  constructor(readonly sql: SqlStorage) {
    sql.exec(`CREATE TABLE IF NOT EXISTS live_rooms (
      document_id TEXT NOT NULL,
      part INTEGER NOT NULL,
      generation TEXT NOT NULL,
      marker TEXT NOT NULL,
      state BLOB NOT NULL,
      kept_at INTEGER NOT NULL,
      PRIMARY KEY (document_id, part)
    ) WITHOUT ROWID`);
  }

  read(documentId: string): KeptRoom | null {
    const parts = this.sql
      .exec<Row>(
        "SELECT generation, marker, state FROM live_rooms WHERE document_id = ? ORDER BY part",
        documentId,
      )
      .toArray();
    if (parts.length === 0) return null;
    const { generation, marker } = parts[0];
    const state = Buffer.concat(parts.map((part) => new Uint8Array(part.state)));
    return { generation, marker, state };
  }

  write(documentId: string, { generation, marker, state }: KeptRoom): void {
    const parts = Math.max(1, Math.ceil(state.length / PART_BYTES));
    for (let part = 0; part < parts; part++) {
      this.sql.exec(
        "INSERT OR REPLACE INTO live_rooms VALUES (?, ?, ?, ?, ?, ?)",
        documentId,
        part,
        generation,
        marker,
        state.slice(part * PART_BYTES, (part + 1) * PART_BYTES),
        Date.now(),
      );
    }
    this.sql.exec(
      "DELETE FROM live_rooms WHERE document_id = ? AND part >= ?",
      documentId,
      parts,
    );
  }

  forget(documentId: string): void {
    this.sql.exec("DELETE FROM live_rooms WHERE document_id = ?", documentId);
  }

  /** Forgets rooms nobody came back to. */
  prune(open: Set<string>): void {
    const old = this.sql.exec<{ document_id: string }>(
      "SELECT DISTINCT document_id FROM live_rooms WHERE kept_at < ?",
      Date.now() - KEEP_MS,
    );
    for (const { document_id } of old.toArray()) {
      if (!open.has(document_id)) this.forget(document_id);
    }
  }
}
