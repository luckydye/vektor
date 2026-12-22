# native/core

N-API bindings for the Rust data layer in [`core/`](../../../core). This is the
addon the TS server crosses once per space operation: the addon owns space
databases, blobs and after-commit changes; the server keeps the global auth
database and HTTP.

## Build

```sh
bun i
bun run build        # -> ../../src/core/native/core-<platform>-<arch>.node
bun run build:debug  # unoptimised
```

`task setup` and `task compile` run this automatically. Like the other addons,
the generated `.node`, `addon.ts` and `index.d.ts` are git-ignored.

## API

The build downloads the search embedding model once (`core/scripts/fetch-model.sh`)
and compiles it in.

The generated `index.d.ts` is authoritative. Two classes:

- `CorePlatform.open(locate, onChange, optionsJson?)` — one per process.
  `locate(spaceId)` says where a space's database is.
  `space(id, actorJson?)`, `spaceAt(id, locationJson, actorJson?)`,
  `createSpace(…)`, `getSpace`, `purgeSpace`, `closeSpace`, `invalidate`,
  `checkForeignWrites`, `evictIdleSpaces`.
- `CoreSpace` — a space bound to an actor.
  `invoke(method, argsJson?)`, `tx(callback)`, `txInvoke(txId, method, argsJson?)`,
  `withActor(actorJson)`, `read`, `update`, `invalidate`,
  `checkForeignWrites`.

`method` is `"<facade>.<verb>"` and mirrors `SpaceHandle` in
`core/src/space/handle.rs`: `documents.get`, `documents.patchProperties`,
`chat.append`, `access.grant`, `series.ingest`, … Arguments and results are
JSON objects with camelCase keys. A missing result is `null`.

`tx` runs one core transaction. The callback receives an id; every
`txInvoke(id, …)` inside it joins the transaction. The outer promise commits on
resolve and rolls back on reject.

Changes are delivered as one JSON payload per commit:
`{ spaceId, changes: SpaceChange[] }` (the same discriminated union as
`server/src/realtime/changes.ts`, plus `wake`, `searchRefresh`, `series` and
`reloaded`).

## Actor

Writes that store a creator need an actor. Pass `{ "userId": "user_…" }` (and
optionally `attribution`) to `space`/`spaceAt`, or call `withActor` on a handle.
A handle without an actor writes as the system.

## Notes

- The addon is headless: it never decides authorization. The server still
  computes access and passes readable ids where the core accepts them.
- Space locations are local by default (`<data>/spaces/<id>.db`). Hosted or
  explicit locations go through `spaceAt` with
  `{ "kind": "file", "path": … }`, `{ "kind": "memory" }` or
  `{ "kind": "remote", "url": …, "authToken": … }`.
- Don't await anything that is not a core call inside `tx`; the transaction
  holds the space's only writer.
