import type * as Y from "yjs";

const SEED_CLIENT_ID = 1;

export function withPinnedYjsSeed<T>(ydoc: Y.Doc, seed: () => T): T {
  const liveClientId = ydoc.clientID;
  ydoc.clientID = SEED_CLIENT_ID;
  try {
    return seed();
  } finally {
    ydoc.clientID = liveClientId === SEED_CLIENT_ID ? SEED_CLIENT_ID + 1 : liveClientId;
  }
}
