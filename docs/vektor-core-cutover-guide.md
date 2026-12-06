# Migrating a space data-layer module to vektor-core

Branch: `vektor-core-cutover`. The addon lives in `server/native/core`; the TS
transport is `server/src/core/client.ts`. Read those before starting.

## Goal

Remove SQL and SQL-backed helpers from `server/src/db/space/<module>.ts` by
calling the Rust core. Keep the module's exported names, signatures, types and
error classes so call sites do not change. Pure helpers (slug formatting, cursor
codecs, in-memory version counters, key builders) may stay in TS until the core
facade exposes them.

## Calling the core

```ts
import { invoke, coreTx } from "#core/client.ts";

const value = await invoke<T>(s, "documents.get", { id }, { userId });
```

- `method` is `"<facade>.<verb>"`; args/results are camelCase JSON.
- Pass an actor for writes that store a creator/audit user:
  `invoke(s, method, args, { userId })`. The TS functions usually have a
  `userId`, `createdBy`, `owner` or `actorUserId` argument to use.
- Reads need no actor.
- For a TS function that used `s.tx(async tx => { ... })`, use `coreTx` so the
  composed calls share one Rust transaction:

```ts
return coreTx(s, actor, async (tx) => {
  const a = await tx("documents.get", { id });
  await tx("documents.archive", { id });
  return a;
});
```

Do not call `coreTx` when the core method already owns its transaction.

## Date and shape adapters

The core returns Unix **seconds** for most timestamps and **milliseconds** for
chat/series/run values. Drizzle returned `Date`. Convert in the TS module:

```ts
type CoreRow = Omit<Row, "createdAt" | "updatedAt"> & { createdAt: number; updatedAt: number };
const toRow = (r: CoreRow): Row => ({
  ...r,
  createdAt: new Date(r.createdAt * 1000),
  updatedAt: new Date(r.updatedAt * 1000),
});
```

Match the exact shape the module exported before. If a consumer expects
`undefined` for an empty string/zero, restore that in the adapter.

## Errors

The addon raises `Error` with the core's message, prefixed `invalid:`, `not
found:`, `conflict:` etc. If a module exports a specific error class (for
example `InvalidDocumentParentError` or `CategorySlugTakenError`), catch and
rethrow the class based on the message so existing route error handling keeps
working.

## Missing dispatcher methods

If the method is not in `server/native/core/src/dispatch/*.rs`, add it there.
Use the core module functions directly when they are `pub`; otherwise use the
`SpaceHandle` facade in `core/src/space/handle.rs`. Add serialisation derives in
`core/` only if a return type needs them.

Only edit the dispatch file assigned to you. Do not edit `dispatch/mod.rs`;
the module is already registered.

## Checks

Run from `server/`:

```sh
bunx tsc --noEmit --pretty false 2>&1 | grep -E '<your files>'
```

The repository already has unrelated generated/type errors, so filter to the
files you touched. Do not run the full test suite. In `server/native/core`:

```sh
cargo check
```

Do not run `cargo fmt` on a manifest that includes `core/`; it reformats the
whole crate. Format only files you own if needed.
