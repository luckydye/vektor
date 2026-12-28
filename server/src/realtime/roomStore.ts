/** What people who edit a document together share, besides the document itself. */
export interface KeptRoom {
  /** Clients that joined another one have to load the document anew. */
  generation: string;
  /** The stored content this belongs to. */
  marker: string;
  state: Uint8Array;
}

/** Keeps rooms for a server that forgets them while its clients stay connected. */
export interface RoomStore {
  read(documentId: string): KeptRoom | null;
  write(documentId: string, room: KeptRoom): void;
  forget(documentId: string): void;
}
