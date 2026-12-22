# vektor-core

Headless Rust data layer of vektor: everything between a space's database /
object storage and a frontend. The TypeScript server (`server/`) is one consumer,
through a napi addon; `examples/own_frontend.rs` is another, with its own access
rules, and runs as a test (`tests/own_frontend.rs`).

**Status:** compiles warning-free (rustc 1.92, `yrs` 0.26, `libsql` 0.9); `cargo test`
runs the unit tests, an in-memory end-to-end test (`tests/platform_wiring.rs`) and
the domain tests: `tests/space/` has one file per `SpaceHandle` domain, each
against a space on disk (`cargo test --test space`).

Checks against data the TS server wrote (all skip unless their env is set; point
them at a copy, they write):

- `tests/ts_space.rs` `reads_and_writes_a_ts_written_space` (`VEKTOR_TS_SPACE_DIR`,
  `VEKTOR_TS_SPACE_ID`): documents, content, properties, revisions, comments,
  audit log, uploads and the file index.
- `tests/ts_space_more.rs` (`VEKTOR_TS_SPACE2_DIR`, `VEKTOR_TS_SPACE2_ID`,
  `VEKTOR_TS_USER_ID`): canvas (base plus live segments), content and revisions
  spilled to blobs, workflow documents, schedules, runs and their encrypted
  resume state, secrets, access tokens, share links, series points and queries,
  categories, extensions, chat sessions, preferences.
- `tests/ts_space.rs` `codec_matches_ts` (`VEKTOR_CODEC_DIR`): HTML <-> Y.Doc and
  canvas body markdown, against files the TS codec wrote, both directions.

Each was run with the TS server reading the core's writes back as well. All
matched except `data-style` key order (risk 2 below).

## Design rules

- **Space databases only.** The global (auth) database — users, sessions,
  groups, the space index — belongs to the consumer (today the TS server with
  better-auth). The core is told where a space's database is through a
  `platform::locator::SpaceLocator` and never opens anything else. Slug
  uniqueness, allocation, listing spaces, member counts and retention are the
  consumer's too.
- **No authorization.** The crate stores and returns ACL rows, grant chains and
  ancestry; it never takes a principal to refuse a call. Listings and search
  take the ids a reader may see. Resource types and permissions are free-form
  strings, a new space has only the grants passed in `NewSpace::grants`, and no
  group is implied: a consumer with a public group passes it.
  Group membership is the consumer's: `acl::directory::space_grantees` returns
  the user and group ids a space grants to.
- **Safe content.** Document content and revisions are sanitized as HTML unless
  the document's type is in `SpaceDeps::raw_content_types`, and a readonly
  document refuses new content with `Error::Readonly`. `documents().touch`
  writes what it is given.
- **Ids come from the core.** Every operation that creates a row returns its id.
  A space's location depends on its id, so that one is taken up front with
  `create_id(IdType::Space)`.
- **No live collaboration.** Rooms, presence and merging live editors belong to
  the consumer, which writes the outcome back.
- **Headless.** Writes `emit` `SpaceChange`s to a `ChangeSink`; the consumer maps
  them to topics. Every committed document write is a `Document` change. No HTTP,
  sessions or job VM. After-commit work is a change as well: `Wake` (something
  is due: schedules, emails, series maintenance, file text), `SearchRefresh`
  (`search().index_document`), `Series` (points ingested).
- **TS owns migrations** until cutover. `db/migrate.rs` creates the final schema
  on an empty database and otherwise requires exactly `LATEST_SPACE_MIGRATION`. Data from
  older TS versions is expected to have been migrated; the core reads only the
  current formats.

## Entry point

```rust
let config = Config::from_env();
let deps = SpaceDeps::from_config(&config)?.with_embedder(Arc::new(LocalEmbedder::default()));
let platform = Platform::open(deps, config).await?;        // locator from config
let space = platform.space("space_…").await?.with_actor(Actor::user("user_…"));
let doc = space.documents().get("doc_…").await?;
let messages = space.chat().messages(&session_id, None, 50).await?;
let created = platform.create_space(Actor::user("user_…"), &location, new_space).await?;
```

`SpaceHandle` has every operation on a space, grouped by domain (`documents`,
`properties`, `revisions`, `canvases`, `comments`, `categories`, `files`,
`search`, `runs`, `schedules`, `runners`, `series`, `access`, `chat`, `ai`,
`secrets`, `extensions`, `audit`, `preferences`, `emails`, `integrations`), plus
the space's own `read`, `update` and `tx`. The table in `space/handle.rs` lists
them one per line; the functions behind them are crate-private.
`handle.store()` is only for a consumer's own SQL and blobs. Operations over a whole space that need no open store sit on
`Platform` (`create_space`, `get_space`, `wipe_space_at`).

**Services are bound once.** The consumer's services (secrets key, embedder,
run-log settings, manifest reader) and its settings (upload URLs, series limits,
the weekly AI token cap, raw content types) are a `platform::deps::SpaceDeps`
handed to `Platform::open`; store code reads them as `s.deps()`, so operations take
only data. Without an embedder, search ranks by keywords; with one, a failed
embedding is an error. `search::local::LocalEmbedder` (feature
`local-embeddings`) compiles a 66 MB model in, which `scripts/fetch-model.sh`
downloads before the first build; any other model implements `Embedder`.
`Platform::embed_query` embeds once for a search over several spaces.

**Writes carry an actor.** `space.with_actor(Actor { user_id, attribution })`
binds the acting user, and the app acting for them, to the handle. Every write
records it (`created_by` columns, audit log user and attribution), so no
operation takes a user argument for that. A handle without an actor writes as
the system, and a write that stores a creator then fails. Job tokens parse into
an `Actor`.

**One clock.** Store code reads the time from the store (`s.now_ms()`,
`s.now_secs()`), which reads the platform's `time::Clock` (`SystemClock` by
default; tests swap it with `Platform::set_clock`). Pure helpers take the time
as a `now_ms` / `now_secs` argument; `time::now_*` is for code without a store.

**In-memory state is per space.** Caches (document tree, property keys,
mention counts, series listings) and live state (change counters, canvas
working sets, active runs, maintenance times) sit in a `db::SpaceState` that
every store of the space shares, transactions included; the platform hands out
the same one for as long as any store of the space is alive.
`Platform::close_space` also clears the live state.

**Foreign writes are detected.** The core is meant to be a space's only
writer, but a migration run, a restored backup or a manual edit can
still commit to a local file. Each space writes through one connection (reads
use a small pool), so `PRAGMA data_version` on that connection moves only for
such foreign commits; the space's caches are then dropped and
`SpaceChange::Reloaded` goes to the sink. Writes, transactions and the cached
reads (document tree, property keys) check first. Remote databases are not
watched.
On `Reloaded` the consumer tells realtime clients to refetch and runs
`search().index_stale_documents()`.
What spans spaces (the series object cache and its byte budget) is in the
platform's `db::SharedState`.

`Platform::open` uses `<data>/spaces/<id>.db` files (or memory with
`VEKTOR_IN_MEMORY_DB=1`); a consumer with its own index passes its locator to
`Platform::open_with`.

## Layout

| Module | What |
| --- | --- |
| `db`, `schema` | libsql wrapper, `SpaceStore` (tx, emit), ids, cursors; space DDL |
| `blob`, `platform::s3_blob_store` | keyed byte storage, local and S3 |
| `platform` | config, `SpaceLocator`, the `Platform` cache of open spaces, space lifecycle, job cache |
| `space` | space-wide tables: metadata, preferences, profiles, secrets, extensions, integrations, audit log, email outbox, change sequence |
| `documents` | document rows, content, revisions, properties and triggers, filters, categories, comments; the editor schema and HTML <-> Y.Doc codec (`yrs`) |
| `canvas` | canvas base format, working set, snapshot JSON |
| `search` | query language, ranking, embeddings, search index, document search |
| `files` | file rows, storing and deleting uploads, text extraction |
| `git` | repositories stored as blobs with a local bare cache: smart HTTP, server-side commits, browsing, LFS (runs the system `git`) |
| `jobs` | runs and logs, workflow/agent schedules, runners, job tokens, step caches, artifacts |
| `series` | time series storage, queries, maintenance |
| `acl` | grants, roles, access tokens, share links, apps, actor |
| `ai` | chat sessions, AI config, system prompt, usage |
| `wire`, `time`, `digest`, `secrets` | value formatting/parsing, canonical JSON, UTF-16 offsets, URI components, base64; clock, calendar and ISO dates; SHA-256/HMAC; AES-GCM secrets |

## Conventions

- Timestamps: row timestamps are Unix seconds, runs/jobs/series and parsed
  dates are milliseconds (`crate::time`). Both are plain `i64`. Chat sessions
  and messages return milliseconds although their columns hold seconds, as the
  TS chat API does.
- Where stored text, a hash or a frontend offset depends on how values are
  formatted (number to text, value to text, canonical JSON, UTF-16 lengths,
  base64), use `crate::wire`; never re-derive it.
- `SELECT` with explicit column lists; row structs have `COLUMNS` and `from_row`.
- Shared building blocks, before writing another: `db::and_conditions` (WHERE
  clauses), `Db::query_all_in` (long `IN` lists), `db::cursor::{seek_before,
  split_page}` (keyset pages), `space::preferences` (preference rows),
  `acl::credentials` (token/link rows), `crate::static_regex!`, `Error::invalid`.
- Row structs serialize camelCase, matching the objects the API returns.
- Anything that must be atomic runs in `s.tx(..)`.

## Known fidelity risks (verify with TS-generated golden fixtures)

1. **HTML parser** (`documents/schema/element.rs`) follows `html5parser` (no
   implicit tag closing); 15 malformed-HTML cases matched TS, others may not.
2. **Yjs key order**: `yrs` maps are unordered, so object-valued attributes /
   marks with >1 key (a spreadsheet cell's `data-style`) come out of a Y.Doc in
   a different key order than Yjs keeps (same content).
3. **Markdown**: `pulldown-cmark` instead of `marked`. Matched on the tested
   cases (lists, tasks, tables, code, quotes, marks, breaks); bare-URL autolinks
   (marked's GFM linkify) are not produced.
4. **Canvas line bounds** approximate connector routes; R-tree bboxes in
   `.vcanvas` bases written by Rust can differ from TS-written ones.
5. **Cron** is a hand-written evaluator (DOM/DOW AND-ed; unconfirmed vs `cron-schedule`).
6. Dates without an offset are read as UTC everywhere (TS uses process-local time).
7. Series string values sort by UTF-8 bytes, JS by UTF-16 units.

## Left to the consumer

- The global database: users, groups, sessions, the space index and slug
  uniqueness, allocating and reclaiming space databases, retention.
- Access decisions (`acl/guards.ts` and the listings built on them).
- Running what is due: workflow schedules, email delivery, series maintenance and the
  text of files the core cannot read, such as PDFs (`files().claim_text`)
  (`next_at`, `claim_due` and `maintain` on the handle).
- Realtime fan-out of `SpaceChange`s, and the canvas room reload after a revision restore.
