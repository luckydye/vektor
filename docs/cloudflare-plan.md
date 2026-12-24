# Vektor on Cloudflare

The plan for running Vektor as a Cloudflare Worker with one Durable Object per space, behind Cloudflare Access. The self-hosted `vektor` binary stays a first-class target. Cloudflare instances start empty; existing instances are not migrated.

## Status

| | |
|---|---|
| Core compiles to wasm, with its own SQL and R2 backends | done (`core/src/db/conn_do.rs`, `core/src/blob/r2.rs`) |
| Core owns the space schema and its migrations | done (`core/src/db/migrate.rs`) |
| Host-specific code behind `Services` | done, except the agent (see below) |
| Sign-in behind `Identity`, with helpers for signed tokens | done (`packages/identity`) |
| Runner callbacks name their space | done (`/api/v1/spaces/[spaceId]/runs/[runId]/call`) |
| Wasm binding, Worker, Durable Objects, Access provider | not started |

Checked on 2026-12-24 with a throwaway binding: the dispatch table of `server/native/core` compiles to wasm after changing two lines of error mapping. Against a mock of `ctx.storage.sql` (Bun's SQLite, refusing `BEGIN` and more than 100 parameters) it created a space, wrote and read documents, searched, and published changes. Nothing has run on the real Workers runtime, and R2 has not been tried.

## Shape

```
 Browser                      CLI, native apps, runners
    │ Access login               │ service token or bypass rule
    ▼                            ▼
 ┌───────────────────────────────────────────────┐
 │ Worker: static assets, routing by space       │
 └──────┬─────────────────────────────┬──────────┘
        │ requests for a space        │ everything else
        ▼                             ▼
 ┌─────────────────────┐  SQL   ┌──────────────────┐
 │ SpaceDO             │───────►│ GlobalDO         │
 │ one per space:      │        │ users,           │
 │ Hono API, pages,    │        │ space index      │
 │ core (wasm), SQLite,│        └──────────────────┘
 │ WebSockets, alarm   │───────► R2, Workers AI, email
 └─────────────────────┘
```

- **The app runs inside the `SpaceDO`,** next to its database. Running it in the Worker would make every query a network call.
- **Requests without a space** (`/spaces`, `/api/v1/users`, cross-space search) run the same app in the Worker, which reaches spaces over RPC.
- **ACLs stay in each space's database.** Listing and searching across spaces ask every `SpaceDO`, as today's loop does. There is no mirrored membership index.
- **D1 is the fallback for `GlobalDO`** if one object becomes a bottleneck.

### Finding the space of a request

| Request | Space comes from |
|---|---|
| `/api/v1/spaces/[spaceId]/…`, `/events/[spaceId]`, node and screen sockets | path |
| `/[spaceSlug]/…` pages and share links | slug, looked up in `GlobalDO` |
| `/api/mcp`, `/api/v1/chat/completions` | `X-Space-Id` header |
| `/api/v1/access-tokens` | `?space=` |
| `/api/v1/chat/acp` | the request body today; the Worker should not have to parse it, so move it to the header |
| `/api/v1/auth/cli` and its token exchange | nothing; pending approvals are an in-memory map, which has to move into `GlobalDO` |

## Work

### 1. Core binding

A wasm sibling of `server/native/core` that shares its `dispatch/`.

- Take `napi::Error` out of `dispatch/mod.rs`. `platform.rs`, `space.rs`, `body.rs` and `files.rs` need `wasm-bindgen` versions with the same method names, so that `server/src/core/client.ts` works with either.
- Leave out git and the job cache, which the core does not build for wasm.
- Write the JS side of `JsSql` (`rows`, `begin`, `finish`) and `JsBucket` (`put`, `get`, `open`, `head`, `delete`, `copy`, `list`, `create_upload`). `begin`/`finish` have to hold a `ctx.storage.transaction()` callback open between them.
- A space other than the object's own is an RPC stub with the same `invoke(method, args)`, which already takes and returns strings. `coreTx` works only on the object's own space; its two callers (`chat/turns.ts`, `acl/roleWrites.ts`) need no more than that.
- Implement the core's `Embedder` on Workers AI. The native build uses `LocalEmbedder` (ONNX), which does not exist on wasm.

### 2. Entry points

`server.ts` is Node throughout, so this is a new `worker.ts` with the Worker's `fetch` and both classes. It reuses `createApiRouter` and `registerWebRoutes`.

- What `startServer` does for all spaces at startup (`chat.restoreInterrupted`, `canvas.migrate`, `spaceHost.at`) happens when a `SpaceDO` starts.
- Purging expired spaces becomes an alarm in `GlobalDO`.
- Static assets are served by the Worker's assets binding instead of `createEmbeddedClientAssetMiddleware`.
- `/metrics` and process signals have no counterpart. Logs go to the console.

### 3. Services

| Service | On Cloudflare |
|---|---|
| `authDb` | a Drizzle proxy that sends SQL to `GlobalDO`; the server opens no transactions on it |
| `spaceDatabase` | allocate: a row in the index; purge: `deleteAll()` in the object |
| `identity` | the Access provider |
| `spaceHost` | `ctx.storage.setAlarm`; `runSpaceWork` already says when it is next due |
| `docSerializer` | in the object, without a pool |
| `mailer` | an email binding or an HTTP provider |
| `imageTransformer` | Cloudflare Images; returning `null` serves originals until then |
| `pdf` | `null` at first; the crate may build for wasm |
| `passwordHasher` | PBKDF2 through WebCrypto |
| `moduleParser` | open: it is part of the native `exec` addon, and app drafts are checked with it |
| `fetch` | plain `fetch`, plus the URL checks of `utils/ssrf.ts` that need no DNS |
| `transcriber` | an outside service, or unavailable |
| `jobs` | see below |
| `git` | `null` |

### 4. Cloudflare Access

A provider in `packages/identity`, chosen in `services/identityProvider.ts`. It reads `Cf-Access-Jwt-Assertion`, checks it with `verifyToken` and answers with `identityFromClaims`. Three things need care:

- **Groups** are not in the token by default. Custom OIDC claims arrive under `custom` and are cut at about 1 KB, so they are unfit for authorization. Read groups from Access's `get-identity` endpoint, refreshed like `refreshGroups` does.
- **Service tokens** have an empty `sub`, which makes `accountFromClaims` throw. They get a request through Access but name nobody: resolve them to `ANONYMOUS` and let Vektor's own token decide.
- **Email** counts as verified, because Access vouches for it; the token does not say so itself.

Access stops everything that is not a signed-in browser. Each of these needs a bypass rule or a service token, and each already has its own credentials in Vektor:

| Traffic | Vektor's own check |
|---|---|
| Runner callbacks, `/api/v1/spaces/*/runs/*` | the run's token |
| CLI, API clients, `vektor node` | access token |
| Desktop and mobile apps | their sign-in flow, which needs a look |
| Share links and public spaces | link password, or public by intent |

### 5. Realtime

`SpaceSync` already groups live state by space, and `acceptRealtimeConnection` takes any socket with `send` and `close`.

- Replace `realtimeServer.ts` and `nodeServer.ts` with `WebSocketPair`.
- `acl/events.ts` reaches listeners in one process. A change to a space stays in its object, but a change to a user's groups has to reach every space they are connected to.
- Rooms are written within about 5 seconds of an edit. A deploy or eviction can drop what came after; clients then resync. Test this case.
- Start without hibernation. Clients send an application-level ping every 25 seconds, which also rechecks access and would wake the object each time. **A space with an open tab is therefore billed continuously.** Hibernating needs rooms rebuilt from storage and pings answered without waking the object.

### 6. Agent

`agent/worker.ts` runs in a Bun `Worker` and imports `services/bun/fetch.ts`, `pdf.ts` and, through `setup.ts`, `native.ts`.

- Pass those in from `Services`, for both targets, then run the agent inside the `SpaceDO`.
- Leave out the JavaScript tool, which needs the native VM.
- An object can be evicted during a long turn. `chat.restoreInterrupted` and `resumeChatTurns` cover that, but a turn has to keep its object alive in the normal case.
- `just-bash` and the agent share the object's 128 MB with everything else.

### 7. Jobs

Jobs and workflows run on external runners ([runners.md](runners.md)), with `VEKTOR_INTEGRATED_RUNNER=0`. The runs themselves are still tracked by `vektor-jobs`, which pulls in Boa, processes and scratch directories. Put those behind a feature, so that `remote.rs` and `workflow.rs` build for wasm. Running jobs on Cloudflare itself, through Worker Loader, can come later as another runner.

## Left out at first

Git hosting and LFS, on-device transcription, server-side speech, the Discord bot (it holds a gateway connection open), `pandoc` and `rsvg-convert`, and the agent's JavaScript tool.

## Limits

From Cloudflare's documentation, December 2026, paid plan:

| Limit | Value | Vektor |
|---|---|---|
| Worker size, uncompressed | 64 MiB | about 15 MB: core 6.9, API and agent 5.1, page renderer 2.9 |
| Memory per isolate | 128 MB | **the tight one**; large canvases, Office files and agent turns |
| Startup | 1 s | not measured |
| CPU per request | 30 s, up to 5 min | |
| Database per object | 10 GB | files are in R2 |
| Row or blob | 8 MB | check canvas and revision snapshots |
| Bound parameters | 100 | the core binds lists as one JSON parameter |
| Request body | 100 MB on Free and Pro domains | caps upload size |

## Order

1. **A document over HTTP.** Core binding, `SpaceDO`, `GlobalDO`, Access. Sign in, create a space, edit and read a document.
2. **Editing together.** Realtime and alarms.
3. **Files and search.** Uploads in R2, embeddings, email.
4. **Agent, then runners.**

Step 1 settles what is still unproven: transactions on real storage, whether reads during an open transaction see its uncommitted writes, startup time, and memory.

## Rules until then

- Reach the host only through `Services` in the server, and through `BlobStore`, `SpaceLocator`, `ChangeSink`, `Embedder` and `Config` in the core.
- In a transaction, wait for nothing but database calls.
- Work after a commit is a `SpaceChange` or an `after_commit` task, never a background loop.
- No new C dependencies in the core's wasm build.
- A new route names its space in the path.

## Open questions

- Can `wrangler` and `@cloudflare/workers-types` be added as development dependencies? Step 1 needs them.
- Should share links and public spaces work without an Access login from the start?
