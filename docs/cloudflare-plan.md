# Vektor on Cloudflare

The plan for running Vektor as a Cloudflare Worker with one Durable Object per space, with sign-in through Cloudflare Access. The self-hosted `vektor` binary stays a first-class target. Cloudflare instances start empty; existing instances are not migrated.

API, pages, sign-in, share links, public spaces, live editing, image resizing, PDF text, semantic search, jobs, workflows and the built-in agent work on `workerd`, with the core as WebAssembly in the space's object, D1 and R2. `make dev-worker` starts it. It has not been deployed yet.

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
 │ one per space:      │  SQL   │ users, roles,    │
 │ Hono API, pages,    │        │ space index      │
 │ core (wasm), SQLite,│        └──────────────────┘
 │ WebSockets, alarm   │───────► R2, Workers AI, email
 └──────┬──────────────┘
        │ one per job, workflow step or agent script
        ▼
 ┌─────────────────────┐
 │ JobObject           │
 │ VM (wasm), gone     │
 │ when the run ends   │
 └─────────────────────┘
```

- **The app runs inside the `SpaceObject`,** next to its database. Running it in the Worker would make every query a network call.
- **Requests without a space** (`/spaces`, `/api/v1/users`, cross-space search) run the same app in the Worker, which reaches spaces over RPC.
- **Who may enter a space is in D1,** on every host: the roles of users and groups, and who is a guest because of a grant inside. Listing spaces asks no `SpaceObject`, and searching asks only those the person can view. Finer grants, tokens, share links and bots stay in the space's database.
- **Scripts run in a `JobObject` of their own,** so one that hangs or runs out of memory takes nothing else along. It asks the space's object for everything it cannot do itself.
- **A space nobody uses costs only its storage.** Its object also sleeps while tabs are open, see Realtime.
- **A role is written by the space's own object,** so a role taken away stops working there at once. Lists of spaces read D1 directly.
- **The global database is D1.** The server opens no transactions on it, so Drizzle's D1 driver can take the place of `authDb` as it is.

### Routing

A request goes from the Worker straight to its space's object. No shared object sits in between, so spaces do not slow each other down.

| Request | Space comes from |
|---|---|
| `/api/v1/spaces/[spaceId]/…`, `/events/[spaceId]`, node and screen sockets | path; the ID is the object's name, so nothing is looked up |
| `/api/mcp`, `/api/v1/chat/completions`, `/api/v1/chat/acp` | `X-Space-Id` header, likewise |
| `/[spaceSlug]/…` pages, share links, a slug in place of the ID | slug, cached in the Worker, else looked up in D1 |
| `[spaceSlug].<VEKTOR_SPACES_DOMAIN>/…` pages and share links | host; the Worker puts the slug in front of the path and goes on as above |
| `/api/v1/access-tokens` | `?space=` |
| `/api/v1/auth/cli` and its token exchange | none needed; the login is kept in D1 |

`services.fetchApi` follows the same rules, so an agent's call to its own space stays inside the object (`routing.ts`).

**D1 stays off the hot path.** It has one primary, so each isolate keeps the space index, role and user rows it has read for 30 seconds (`queryCache.ts`). A change made in another isolate, such as a renamed space or a user's groups, can take that long to arrive. If reads still get slow far from the primary, read replicas cost nothing extra but need D1's Sessions API.

## Work

### 1. Core binding

`server/native/core-wasm` works and shares its calls with `server/native/core`. Embeddings come from Workers AI (`embeddings.ts`). Uploads and transactions work only inside a space's own object, which is enough as long as every route for a space is sent there.

### 2. Entry points

`server/src/services/cloudflare/worker.ts` answers the API and pages, and a cron trigger purges expired spaces. The Worker expects its tables in D1 to be there: `make deploy-worker` applies `services/cloudflare/migrations` before it deploys, and `make dev-worker` does so locally. A change to `prepareAuthDb` needs a new file there, which has to work with the version still running. Still to do:

- `/metrics` and process signals have no counterpart. Logs go to the console.

### 3. Services

These throw or answer with nothing in `services/cloudflare/index.ts` until they are built:

| Service | On Cloudflare |
|---|---|
| `transcriber` | an outside service, or unavailable |

Email goes out through the `EMAIL` binding (`mailer.ts`) once `VEKTOR_EMAIL_FROM` names a sender on a domain set up for Email Sending. On the free plan it only reaches addresses verified in the Cloudflare account; anyone else needs Workers Paid.

Bots answer with one of the account's own models when `VEKTOR_AI_PROVIDER` is `workers-ai` and `VEKTOR_AI_MODEL` names it (`workersAI.ts`); no key is needed. The free plan has 10,000 neurons a day for all spaces together, search embeddings included. After that bots and search indexing fail until midnight UTC, and nothing is billed.

Images are resized by the `IMAGES` binding, which is billed per distinct transformation; results are kept in R2 under `transforms/`. A lifecycle rule deletes them 90 days after they were written, and the next request creates them again; `make r2-expire` sets it, once per bucket, along with one that deletes what jobs cached after 30 days. The binding takes images up to 20 MB. PDFs are read by the crate behind the native addon, built for wasm (`native/pdf-wasm`). Each call starts with fresh wasm memory, but a large PDF still has to fit into the object's 128 MB. App drafts are checked with the parser of the native `exec` addon, built the same way (`native/exec-wasm`), which also holds the VM for scripts.

### 4. Cloudflare Access

Share links and public spaces work without an Access login, so the Worker is reachable by everyone and Vektor decides who gets in, as it does when self-hosted. Access does the sign-in, as an OIDC issuer (a "generic OIDC" SaaS application). Vektor's `oidc` provider already speaks that, so no new provider is needed.

| Setting | Value |
|---|---|
| `VEKTOR_AUTH_ISSUER` | `https://<team>.cloudflareaccess.com/cdn-cgi/access/sso/oidc/<client-id>` |
| `VEKTOR_AUTH_CLIENT_ID`, `VEKTOR_AUTH_CLIENT_SECRET` | from the Access application |
| `VEKTOR_AUTH_SCOPES` | `openid email profile groups`; the default asks for `offline_access`, which Access does not list |
| `VEKTOR_AUTH_LINK_BY_EMAIL` | `1` when moving an instance with accounts, so people keep theirs |

In Access, turn on PKCE and refresh tokens, and set `<VEKTOR_SITE_URL>/api/auth/oidc/callback` as the redirect URL. Sign-in has been tried against a stub issuer only.

Compared with Access as a gate in front of the Worker, this needs no bypass rules for runners, the CLI, native apps and share links. Groups come with the token instead of a second request. The price is that Access no longer stops strangers before they reach Vektor.

To check with a real Access application:

- The issuer in its discovery document has to equal the setting exactly.
- `refreshSession` shares one refresh between requests in one process, but on Cloudflare a user's spaces are in different ones. Cloudflare does not document whether Access accepts a refresh token more than once. If it does not, refreshing has to happen in one place per session.

### 5. Realtime

Documents, canvases, presence and change events work over `/events/[spaceId]`, served by the space's object. Still to do:

- Node and screen sockets (`nodeServer.ts`). They already reach the object; they belong to the runners' step.
To know:

- A change to a user's groups reaches open connections when something happens in the space: it checks them again at most every 30 seconds, and the user row may be cached for another 30. A space that slept checks them before it sends anything.
- An object sleeps after ten seconds without work, with its sockets open, and is not billed for its memory until something arrives. Each socket keeps who it belongs to and what it has open; the object's SQLite keeps the live state of documents and canvases (`objectConnections.ts`, `roomStore.ts`), so editing goes on without a reload, after a deploy too.
- **A pending timer or an unfinished request keeps the object awake.** Pings are answered without waking it, and idle connections are looked after when something happens anyway. A timer left behind by a request costs its full length in awake time.
- A connection that has more open than fits next to a socket (15 KB) is closed on waking, and the client connects again.
- Workers runs a stream's `pull` outside the request's async context. Code in one that needs the core binds the context first, as `canvasStore.ts` does.

### 6. Agent

Turns run inside the `SpaceObject` (`services/cloudflare/agent.ts`), and an alarm every 30 seconds keeps the object alive while one runs. A turn that a restart cuts short is resumed. The `javascript` tool runs each script in a `JobObject`. Still to do:

- User profiles are updated ten minutes after a chat. The timer keeps the object awake until then; an alarm would let it sleep.
- `just-bash` and the agent share the object's 128 MB with everything else. This is not measured.

### 7. Jobs

The space's object tracks the runs with `vektor-jobs`, built for wasm (`native/jobs-wasm`), and sends each job to a `JobObject` (`jobs.ts`, `jobObject.ts`). A job for a connected node goes there instead. The space stays awake while a run lasts. The job cache is in R2 under `job-cache/`. Still to do:

- Jobs on Cloudflare have no binaries: `exec`, and with it `pandoc` and `rsvg-convert`, fails in a `JobObject`. Such a job needs a machine runner ([runners.md](runners.md)), which will be a paid feature. Nothing limits runners to paying spaces yet.
- External runners have not been tried from a Worker. The check of their address uses Node's `dns.lookup`.
- A scratch directory is in memory and shares the object's 128 MB.

## Left out at first

Git hosting and LFS, on-device transcription, server-side speech, the Discord bot (it holds a gateway connection open), and `pandoc` and `rsvg-convert` without a runner.

## Limits

From Cloudflare's documentation, December 2026, paid plan:

| Limit | Value | Vektor |
|---|---|---|
| Worker size, uncompressed | 64 MiB | 43.1 MB |
| Memory per isolate | 128 MB | **the tight one**: about 40 MB at rest; large canvases, Office files and agent turns are not measured |
| Startup | 1 s | 0.1 s, on a developer's machine |
| CPU per request | 30 s, up to 5 min | |
| Database per object | 10 GB | files are in R2 |
| Row or blob | 8 MB | check canvas and revision snapshots |
| Request body | 100 MB on Free and Pro domains | caps upload size |

## Order

Each step ends when the server specs named for it pass against the Worker. `VEKTOR_TEST_WORKER=1` makes `test/helpers/server.ts` start the Worker instead of the Bun server. Specs that call server code directly instead of over HTTP cannot run this way.

1. **Proof.** Written, and tried by hand: spaces, documents, search across spaces, uploads, transactions, 200 parallel writes and a restart. While a transaction is open, other requests to the object wait for it. Spec: `document-types-api`.
2. **Many spaces, signed in.** Written, and tried by hand. Left: the first real deployment, with a real Access application. Specs: `acl`, `frontend-acl`, `route-access-matrix`.
3. **Editing together.** Written, and tried by hand: two browsers on a document and on a canvas, restarts in between, sleeping with tabs open, access taken away while connected, 100 connections, and an alarm doing a space's work. Spec: `realtime-websocket`, the parts that go over a socket.
4. **Files and search.** Images and PDFs are written, and tried by hand. Embeddings are written, and tried with a stand-in for Workers AI. Email is written; left: a real notification.
5. **Jobs.** Written, and tried by hand: every job function, parallel jobs, failing, hanging and endless ones, workflows and cancelling. Left: external runners. Specs: `job-runners`, `workflow`.
6. **The built-in agent.** Written, and tried by hand with a scripted model: shell, scripts, documents, canvases, PDF pages, stopping, a turn of several minutes and a restart in the middle of one. Specs: `chat-restart-resume`, `bot-channels`.

## Rules until then

- Reach the host only through `Services` in the server, and through `BlobStore`, `SpaceLocator`, `ChangeSink`, `Embedder` and `Config` in the core.
- In a transaction, wait for nothing but database calls.
- Work after a commit is a `SpaceChange` or an `after_commit` task, never a background loop.
- No new C dependencies in the core's wasm build.
- A new route names its space in the path.
- Leave no timer running after a request.
- No random values, timers or network calls at import time: Workers refuses to start.
