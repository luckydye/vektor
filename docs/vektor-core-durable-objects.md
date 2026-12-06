# vektor-core in a Durable Object per space

How the Rust data layer (`core/`) should run on Cloudflare: one Durable Object per space, with the core compiled to wasm inside it. This is the core's half of [cloudflare-hosting-gap.md](cloudflare-hosting-gap.md), which covers the TS server (Worker entry, InstanceDO, auth, realtime, platform components). Nothing here is built yet. Keep this target in mind when changing the core, so it doesn't drift further from it.

## Target

```
 Worker (auth, routing by space id)
   │  RPC / fetch
   ▼
 SpaceDO (one per space)
   ├─ vektor-core (wasm)
   │    SpaceStore ── Db backend ──► ctx.storage.sql   (the space's SQLite)
   │    BlobStore  ─────────────────► R2               (uploads, artifacts, caches)
   │    ChangeSink ─────────────────► hibernatable WebSockets in this DO
   │    SpaceChange::Wake ──────────► ctx.storage.setAlarm
   └─ realtime rooms (yrs, same process as the codec)
```

The core already matches this shape:

- **One database per space.** A DO's SQLite is exactly that, and the core never opens anything else (the global database is the consumer's).
- **Headless.** Writes report through `ChangeSink`, and after-commit work arrives as `SpaceChange`s (`Wake`, `SearchRefresh`, `Series`). In a DO these become WebSocket broadcasts, alarms and queued work.
- **Pure domain code.** yrs, pulldown-cmark, regex, serde, sha2, aes-gcm, argon2, chrono-tz, zip/flate2 and brotli all build for `wasm32-unknown-unknown`. The codec, canvas, search ranking, series, secrets and cron can carry over unchanged.
- **Writes in a DO are serialized**, so the cross-process cache invalidation that a gradual TS → Rust switch needs doesn't arise. The DO is the only writer for its space.

## What has to change in the core

### 1. Database backend (the main piece)

`libsql` 0.9 opens files through bundled C code, and its remote mode runs on tokio and hyper. Neither builds for Workers. All queries go through the core's own `db::Db` / `Row` wrapper, so add a second backend behind it:

- `DoSqlBackend` over `worker::SqlStorage` (`ctx.storage.sql.exec`), with `libsql` kept behind a `native` feature.
- `exec` is synchronous; the core's async API can wrap it as-is.
- **Transactions:** DO SQLite forbids `BEGIN`/`COMMIT`. `SpaceStore::tx` must map to the storage's transaction API (`transactionSync`). That only works when a transaction body awaits nothing but database calls. Audit the `s.tx(..)` bodies: no blob I/O, HTTP or timers inside. TS already enforces the same rule with `assertOutsideTransaction`.
- Nested `tx` keeps working as today: the outermost call is the commit boundary.
- `Db::query_all_in` chunking still applies; check DO's bound-parameter limit.

### 2. Runtime

tokio (`rt-multi-thread`, `fs`, `spawn`, `task_local`) is used in about 19 files. Workers has one thread, no filesystem and its own event loop.

- Put tokio behind the `native` feature.
- `tokio::spawn` becomes `wasm_bindgen_futures::spawn_local`, or work deferred through `ctx.wait_until`; `after_commit` tasks run that way.
- `tokio::sync` can mostly stay (it doesn't need the runtime), or move to `futures` primitives.
- `tokio::time` sleeps and timeouts: alarms, or the `worker` crate's delays.
- `task_local`: check where it is used. A DO runs one space, so plain per-object state usually suffices.

### 3. Storage adapters

| Core piece | Native today | In the DO |
|---|---|---|
| `blob::local` | disk | R2 binding behind `BlobStore` (`put_conditional` → R2 conditional put, `read_stream` ranges → R2 range reads) |
| `platform::s3_blob_store` | reqwest + rustls | not needed; R2 native binding instead |
| job cache (`platform::job_cache_store`) | disk LRU | R2 with TTL, or DO storage |
| transform cache | disk | R2 or the Cache API |
| image transforms | image crate | Cloudflare Images, or serve originals (already a supported fallback) |
| embeddings | consumer's embedder | Workers AI, through the same `SearchRefresh` hook |

### 4. Platform layer

- `Platform` / `SpaceLocator` shrink to "this DO's space". `Platform::open_space_store` returns the one store the DO holds; the open-space cache, `evict_idle_spaces` and `max_open_file_space_dbs` don't apply.
- `Config::from_env` reads Worker bindings and vars instead of `std::env`.
- `platform::space_work::run_space_work` runs from the DO's `alarm()`; `Wake` sets the next alarm.

### 5. Migrations

The core currently requires TS migration 22 and only creates the schema on an empty database. In a DO there is no TS server to migrate first, so the core must own migrations:

- Run them in the DO constructor under `blockConcurrencyWhile`.
- Port the remaining TS migrations, or declare migration 22 the baseline for DO spaces and import existing spaces already migrated.

## Limits to check before committing

- **Memory:** 128 MB per isolate. Large canvas bases, DOCX/XLSX text extraction and image work could exceed it.
- **CPU time** per request and per alarm, for maintenance passes (series compaction, search reindex).
- **Storage:** DO SQLite size cap per object (about 10 GB at the time of writing) and row/blob size limits. Check `blob("snapshot")` columns, embeddings and spilled content (spill to R2 like content over 1 MiB already does).
- **Bundle size:** the core with yrs, chrono-tz and zip will be several MB of wasm. Measure early against the plan's limit.
- **Out of scope for the core:** the job VM, `exec` and the agent worker need a different runner (Worker Loader isolates or Containers); see [cloudflare-hosting-gap.md](cloudflare-hosting-gap.md) §5–6.

## Rules for core changes until then

- Keep host access behind the existing seams: `BlobStore`, `SpaceLocator`, `ChangeSink`, `Config`. Don't add new direct `std::fs`, `std::env`, `std::thread` or tokio runtime calls outside `platform`, `blob` and `db`.
- Never do I/O other than database calls inside `s.tx(..)`.
- Keep after-commit work as a `SpaceChange` or an `after_commit` task, never a background loop.
- Keep the core free of new C dependencies.

## Suggested first steps

1. **Spike:** `cargo build --target wasm32-unknown-unknown --no-default-features` with tokio and libsql gated behind `native`, to see what else fails to compile.
2. Add the `DoSqlBackend` and run the core's unit tests and `tests/platform_wiring.rs` against it, through a test DO in `wrangler dev` or Miniflare.
3. Add the R2 `BlobStore`, then wire `ChangeSink` and alarms in a minimal SpaceDO.
4. Run the TS-data checks (`tests/ts_space*.rs`) against a DO loaded with a copied space, to confirm the format still matches.
