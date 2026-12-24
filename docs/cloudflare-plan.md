# Vektor on Cloudflare

The plan for running Vektor as a Cloudflare Worker with one Durable Object per space, with sign-in through Cloudflare Access. The self-hosted `vektor` binary stays a first-class target. Cloudflare instances start empty; existing instances are not migrated.

The first step runs: the whole API answers from `workerd`, with the core as WebAssembly in the space's object, D1 and R2. `task dev:worker` starts it. It has not been deployed yet.

## Shape

```
 Browser, CLI, native apps, runners
        │
        ▼
 ┌───────────────────────────────────────────────┐
 │ Worker: static assets, routing by space       │
 └──────┬─────────────────────────────┬──────────┘
        │ requests for a space        │ everything else
        ▼                             ▼
 ┌─────────────────────┐ rarely ┌──────────────────┐
 │ SpaceObject         │───────►│ D1               │
 │ one per space:      │  SQL   │ users,           │
 │ Hono API, pages,    │        │ space index      │
 │ core (wasm), SQLite,│        └──────────────────┘
 │ WebSockets, alarm   │───────► R2, Workers AI, email
 └─────────────────────┘
```

- **The app runs inside the `SpaceObject`,** next to its database. Running it in the Worker would make every query a network call.
- **Requests without a space** (`/spaces`, `/api/v1/users`, cross-space search) run the same app in the Worker, which reaches spaces over RPC.
- **ACLs stay in each space's database.** Listing and searching across spaces ask every `SpaceObject`, as today's loop does. There is no mirrored membership index.
- **The global database is D1.** The server opens no transactions on it, so Drizzle's D1 driver can take the place of `authDb` as it is.

### Routing

A request goes from the Worker straight to its space's object. No shared object sits in between, so spaces do not slow each other down.

| Request | Space comes from |
|---|---|
| `/api/v1/spaces/[spaceId]/…`, `/events/[spaceId]`, node and screen sockets | path; the ID is the object's name, so nothing is looked up |
| `/api/mcp`, `/api/v1/chat/completions`, `/api/v1/chat/acp` | `X-Space-Id` header, likewise |
| `/[spaceSlug]/…` pages, share links, a slug in place of the ID | slug, cached in the Worker, else looked up in D1 |
| `/api/v1/access-tokens` | `?space=` |
| `/api/v1/auth/cli` and its token exchange | none needed; the login is kept in D1 |

An object knows its own slug, so it can turn away a request that a stale cache sent to it, and the Worker looks the slug up again.

**D1 has to leave the hot path as well.** It has one primary, and today nearly every request reads it from inside the space:

| Read today | Instead |
|---|---|
| `isActiveSpace` in almost every access check | the object knows whether it holds a space and whether that is deleted |
| the `user` row, in `identity.resolve` | kept in the object for a short time |
| groups, and names of members | the same; a change of groups arrives with the next refresh |

What is left for D1 is signing in, the list of spaces, creating, renaming and deleting spaces, and CLI logins. If reads still get slow far from the primary, read replicas cost nothing extra but need D1's Sessions API.

## Work

### 1. Core binding

`server/native/core-wasm` works and shares its calls with `server/native/core`. Still to do:

- Implement the core's `Embedder` on Workers AI. The native build uses `LocalEmbedder` (ONNX), which does not exist on wasm.
- Uploads and transactions work only inside a space's own object. That is enough as long as every route for a space is sent there.

### 2. Entry points

`server/src/services/cloudflare/worker.ts` answers the API. Still to do:

- Pages: `registerWebRoutes` in both the Worker and the object, and the assets binding in place of `createEmbeddedClientAssetMiddleware`.
- The rest of the routing table; so far only the path and the header are used.
- `initializeDatabases` runs once per isolate, about 15 queries. Make it a step of the deployment.
- Purging expired spaces becomes a cron trigger.
- `/metrics` and process signals have no counterpart. Logs go to the console.

### 3. Services

These throw or answer with nothing in `services/cloudflare/index.ts` until they are built:

| Service | On Cloudflare |
|---|---|
| `mailer` | an email binding or an HTTP provider |
| `imageTransformer` | Cloudflare Images; returning `null` serves originals until then |
| `pdf` | `null` at first; the crate may build for wasm |
| `passwordHasher` | PBKDF2 through WebCrypto |
| `moduleParser` | open: it is part of the native `exec` addon, and app drafts are checked with it |
| `transcriber` | an outside service, or unavailable |
| `startAgent` | see below |
| `jobs` | see below |

### 4. Cloudflare Access

Share links and public spaces work without an Access login, so the Worker is reachable by everyone and Vektor decides who gets in, as it does when self-hosted. Access does the sign-in, as an OIDC issuer (a "generic OIDC" SaaS application). Vektor's `oidc` provider already speaks that, so no new provider is needed.

| Setting | Value |
|---|---|
| `VEKTOR_AUTH_ISSUER` | `https://<team>.cloudflareaccess.com/cdn-cgi/access/sso/oidc/<client-id>` |
| `VEKTOR_AUTH_CLIENT_ID`, `VEKTOR_AUTH_CLIENT_SECRET` | from the Access application |
| `VEKTOR_AUTH_SCOPES` | `openid email profile groups`; the default asks for `offline_access`, which Access does not list |

Compared with Access as a gate in front of the Worker, this needs no bypass rules for runners, the CLI, native apps and share links. Groups come with the token instead of a second request. The price is that Access no longer stops strangers before they reach Vektor.

To check with a real Access application:

- The issuer in its discovery document has to equal the setting exactly.
- Refresh tokens have to be turned on in Access. `refreshSession` shares one refresh between requests in one process, but on Cloudflare a user's spaces are in different ones. If Access accepts a refresh token only once, refreshing has to happen in one place per session.

### 5. Realtime

`SpaceSync` already groups live state by space, and `acceptRealtimeConnection` takes any socket with `send` and `close`.

- Replace `realtimeServer.ts` and `nodeServer.ts` with `WebSocketPair`.
- `acl/events.ts` reaches listeners in one process, which is enough for changes to a space. A change to a user's groups reaches other spaces with the next ping, which rechecks access: within 25 seconds.
- Rooms are written within about 5 seconds of an edit. A deploy or eviction can drop what came after; clients then resync. Test this case.
- No hibernation at first. A space with an open tab is then billed all the time, about 330,000 GB-s a month. The paid plan includes 400,000; beyond that it is about $4 per space and month.

### 6. Agent

Runs after runners work. Until then, chat needs a runner that offers agents.

- `services.startAgent` connects `createAgentRuntime` (`agent/runtime.ts`) directly, inside the `SpaceObject`, where Bun starts a worker.
- Leave out the JavaScript tool, which needs the native VM; `createAgentRuntime` has to allow for having none.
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
| Worker size, uncompressed | 64 MiB | 13.9 MB without pages; the page renderer adds about 2.9 |
| Memory per isolate | 128 MB | **the tight one**: about 40 MB at rest; large canvases, Office files and agent turns are not measured |
| Startup | 1 s | 0.1 s, on a developer's machine |
| CPU per request | 30 s, up to 5 min | |
| Database per object | 10 GB | files are in R2 |
| Row or blob | 8 MB | check canvas and revision snapshots |
| Request body | 100 MB on Free and Pro domains | caps upload size |

## Order

Each step ends when the server specs named for it pass against the Worker. `VEKTOR_TEST_WORKER=1` makes `test/helpers/server.ts` start the Worker instead of the Bun server. Specs that call server code directly instead of over HTTP cannot run this way.

1. **Proof.** Written, and tried by hand: spaces, documents, search across spaces, uploads, transactions, 200 parallel writes and a restart. While a transaction is open, other requests to the object wait for it. Spec: `document-types-api`.
2. **Many spaces, signed in.** Pages, the rest of the routing, D1 off the hot path, sign-in through Access, share links and public spaces. Then the first real deployment. Specs: `acl`, `frontend-acl`, `route-access-matrix`.
3. **Editing together.** Realtime, and a test that alarms do a space's work; they are set, but nothing has checked what they run.
4. **Files and search.** Uploads in R2, embeddings, email.
5. **Runners.** Jobs, workflows and agents on runners. Specs: `job-runners`, `workflow`.
6. **The built-in agent.** Specs: `chat-restart-resume`, `bot-channels`.

## Rules until then

- Reach the host only through `Services` in the server, and through `BlobStore`, `SpaceLocator`, `ChangeSink`, `Embedder` and `Config` in the core.
- In a transaction, wait for nothing but database calls.
- Work after a commit is a `SpaceChange` or an `after_commit` task, never a background loop.
- No new C dependencies in the core's wasm build.
- A new route names its space in the path.
- No random values, timers or network calls at import time: Workers refuses to start.
