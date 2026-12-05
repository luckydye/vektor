# External realtime clients

A page served outside Vektor can use a public space as a realtime transport. It
joins an existing ephemeral presence room, keyed by a **document id** in that
space, and the server broadcasts the state each client publishes.

There is no separate "app" or "game" concept in the protocol: a room is the same
presence room Vektor's own cursors use, and the only change for external clients
is that a public space can be reached without a Vektor session.

## Prerequisites

1. The space is publicly readable: the `public` group holds `viewer` on the
   space. A session-less connection is only admitted to a public space; a
   private space still requires a Vektor session (and a cross-site page will not
   get a `SameSite=Lax` session cookie).
2. Pick a document in that space to act as the room id, for example a small
   "lobby" document created for the purpose. Its content is irrelevant; the id is
   the room key. The same document can be used by any number of clients.
3. The page is served over HTTPS, so it can open `wss://`. Browsers block `ws://`
   from an HTTPS page.
4. You know the space **id** (not its slug) and the room **document id**. Both
   are stable and can be hardcoded at build time.

The presence room is scoped to the space; the same document id in another space
is a different room.

## Wire format

Every frame is binary:

```text
[1 byte: message type][JSON payload]
```

The relevant types from `server/src/realtime/protocol.ts`:

| type | name               | direction        | payload                                              |
| ---- | ------------------ | ---------------- | ---------------------------------------------------- |
| 6    | `PresenceJoin`     | client → server  | `{ room, clientId, user, state? }`                    |
| 7    | `PresenceUpdate`   | both ways        | client: `{ room, clientId, state }`; server: `{ presence }` |
| 8    | `PresenceLeave`    | both ways        | client: `{ room, clientId }`; server: `{ room, clientId, timestamp }` |
| 9    | `PresenceSnapshot` | server → client  | `{ room, presences: PresenceEnvelope[] }`             |
| 3    | `Error`            | server → client  | `{ message, scope?, room? }`                          |
| 10   | `Ping`             | client → server  | `{}`                                                 |
| 11   | `Pong`             | server → client  | `{}`                                                 |

`PresenceEnvelope` is `{ room, clientId, user, state, updatedAt }`.

The server authorizes the room once, on `PresenceJoin`, against the document's
`viewer` role. In a public space the `public` group already reaches every
document, so an anonymous client passes. A join is answered with a
`PresenceSnapshot` containing every current participant and their latest state.
Later updates are broadcast to the other participants only; the sender does not
receive its own update back. `PresenceUpdate` is only accepted for a `clientId`
that this socket joined.

`clientId` and `user` are client-supplied. They are not verified, which is fine
for a public room but means names and ids are spoofable.

## A drop-in client

The following is plain JavaScript with no dependencies. Save it next to your
page, or paste it into a module script.

```js
const JOIN = 6;
const UPDATE = 7;
const LEAVE = 8;
const SNAPSHOT = 9;
const ERROR = 3;
const PING = 10;
const PONG = 11;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function encode(type, payload) {
  const body = encoder.encode(JSON.stringify(payload));
  const frame = new Uint8Array(1 + body.length);
  frame[0] = type;
  frame.set(body, 1);
  return frame;
}

function decode(frame) {
  const bytes = new Uint8Array(frame);
  return {
    type: bytes[0],
    payload: bytes.length > 1 ? JSON.parse(decoder.decode(bytes.subarray(1))) : {},
  };
}

export class RealtimeRoom {
  #socket = null;
  #joined = false;
  #state = null;
  #closed = false;
  #pingTimer = null;
  #retryTimer = null;

  constructor({ url, room, name, onSnapshot, onUpdate, onLeave, onError, onStatus }) {
    this.url = url;
    this.room = room;
    this.clientId = "";
    this.name = name ?? "Player";
    this.onSnapshot = onSnapshot ?? (() => {});
    this.onUpdate = onUpdate ?? (() => {});
    this.onLeave = onLeave ?? (() => {});
    this.onError = onError ?? (() => {});
    this.onStatus = onStatus ?? (() => {});
  }

  connect() {
    this.#closed = false;
    this.#joined = false;
    // A fresh id per socket: a reconnecting client is a new participant, and an
    // old socket closing late can never evict the new presence.
    this.clientId = crypto.randomUUID();
    const socket = new WebSocket(this.url);
    socket.binaryType = "arraybuffer";
    this.#socket = socket;

    socket.onopen = () => {
      this.onStatus("online");
      // The join carries the latest state, so a reconnect restores it.
      socket.send(
        encode(JOIN, {
          room: this.room,
          clientId: this.clientId,
          user: { id: this.clientId, name: this.name },
          state: this.#state,
        }),
      );
      this.#startPing();
    };

    socket.onmessage = (event) => {
      const { type, payload } = decode(event.data);
      if (type === SNAPSHOT && payload.room === this.room) {
        // Joining is acknowledged by the snapshot; only now will updates land.
        this.#joined = true;
        this.onSnapshot(payload.presences);
      } else if (type === UPDATE && payload.presence?.room === this.room) {
        this.onUpdate(payload.presence);
      } else if (type === LEAVE && payload.room === this.room) {
        this.onLeave(payload.clientId);
      } else if (type === ERROR) {
        this.onError(payload);
      } else if (type === PONG) {
        // Liveness answer; nothing to do.
      }
    };

    const reconnect = () => {
      this.#joined = false;
      this.#stopPing();
      this.onStatus("offline");
      if (this.#closed || this.#retryTimer !== null) return;
      this.#retryTimer = setTimeout(() => {
        this.#retryTimer = null;
        this.connect();
      }, 1000);
    };

    socket.onclose = reconnect;
    socket.onerror = reconnect;
  }

  update(state) {
    this.#state = state;
    if (!this.#joined || this.#socket?.readyState !== WebSocket.OPEN) return;
    this.#socket.send(
      encode(UPDATE, { room: this.room, clientId: this.clientId, state }),
    );
  }

  leave() {
    this.#closed = true;
    this.#stopPing();
    if (this.#retryTimer !== null) {
      clearTimeout(this.#retryTimer);
      this.#retryTimer = null;
    }
    if (this.#socket?.readyState === WebSocket.OPEN) {
      this.#socket.send(encode(LEAVE, { room: this.room, clientId: this.clientId }));
    }
    this.#socket?.close();
  }

  #startPing() {
    this.#stopPing();
    this.#pingTimer = setInterval(() => {
      if (this.#socket?.readyState === WebSocket.OPEN) {
        this.#socket.send(encode(PING, {}));
      }
    }, 25_000);
  }

  #stopPing() {
    if (this.#pingTimer === null) return;
    clearInterval(this.#pingTimer);
    this.#pingTimer = null;
  }
}
```

Usage:

```js
const room = new RealtimeRoom({
  url: "wss://vektor.example.com/events/<space-id>",
  room: "<document-id>",
  name: "Ada",
  onSnapshot(presences) {
    // The full current state, including this client.
    console.log(presences);
  },
  onUpdate(presence) {
    // One player's latest state.
    console.log(presence.clientId, presence.state);
  },
  onLeave(clientId) {
    console.log("left", clientId);
  },
  onStatus(status) {
    console.log(status);
  },
});

room.connect();
room.update({ x: 10, y: 20 });
```

## Caveats

- **Ephemeral.** State lives in memory and disappears when the last client
  leaves or the server restarts.
- **Last write wins.** One state per `clientId`; there is no event log, so this
  is a state-sync transport, not a message queue.
- **Client-authoritative.** The server relays; it does not validate, simulate or
  order state.
- **Broadcast cost is O(participants).** Every update is one frame to every other
  participant. There is no server-side rate limit on a public room; do not run a
  high-frequency client on an instance you cannot afford to have flooded.
- **No identity.** Anonymous callers share the `public` group and choose their
  own `clientId` and display name.
