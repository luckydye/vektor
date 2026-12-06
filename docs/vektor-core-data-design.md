# vektor-core: a data-oriented design

Keep each open space's metadata in memory as compact columns, keep SQLite as the
durable format, and make reads and writes batches of plain data. Hot reads
(tree, properties, filters, grants) then issue no SQL at all, and writes become
fewer, larger transactions.

Status at 22e05850 (branch `vektor-core`): the benchmarks and per-space state
are done, foreign writes are detected and announced, and the next step is the
SQLite fast path. See [Plan](#plan-remove-costs-in-order-of-size). Nothing here
changes the on-disk format.

```
 Consumers ──read──▶ Readers ──────────▶ Snapshot (Arc)  ◀──swap── ChangeSet
 (routes, agent,     read(&[Query])      columns · CSR ·            applied,
  napi)                  no SQL          bitsets                    then published
     │                                       ▲                          ▲
     └──write──▶ Writer task ──commit────────┼──────────────────────────┘
                 write(actor, Vec<Write>)    │                │
                                             │ load once      ▼ batch tx
                                       SQLite space db     Blob store
 ChangeSink ◀── change set after commit (realtime, search, wake)
```

## Today every call pays for SQL, allocation and an index rebuild

The core is a faithful port of the TS data layer and inherits its costs. Read
from the code (the next section measures them):

| Where | What happens on every call | Cost class |
| --- | --- | --- |
| `SpaceStore::tx` | Opens a new connection and runs 4 pragma statements, then `BEGIN IMMEDIATE` | file open + syscalls per transaction |
| `Db::query_*` | Prepares the SQL text again; `IN` lists rebuild SQL with `format!` per 500-id chunk | parse + plan per call |
| Row mapping | Every text column becomes an owned `String`; properties become a `serde_json::Map` per document | allocations per field |
| Tree walks | Cached `Vec` of string nodes; each walk rebuilds a `HashMap<&str, …>` parent index | O(n) hashing per listing |
| Filters, breadcrumbs, grants | SQL per request even though the data is small and hot | round trips |
| Caches | ~~16 process-wide `static Mutex<HashMap<space_id, …>>`~~ Now per space in `SpaceState`; the version counters are atomics. Reading a cache still locks a type-keyed slot map, and a hit clones what it holds | a lock, a hash lookup and a copy per cache hit |

## Measured: the largest costs are query plans, then connections

2026-12-06. A generated space of 100k documents (a tree of fan-out 10
plus a 64-deep chain), 10 properties each (1M property rows), 10 categories and
~1k grants. Core: `cargo bench --bench space` (criterion, release + LTO, through
`SpaceHandle`). TS: `core/benches/ts_baseline.ts`, the same operations through
the TS data-layer functions under Bun, on a copy of the same file. The floor is
the statement alone on `bun:sqlite`, prepared, with one reused connection.
Windows 11, local disk; medians.

| Operation | core | TS | SQLite floor | Where the time goes |
| --- | ---: | ---: | ---: | --- |
| open a document (meta + content) | 106 µs | 634 µs | 19 µs | libsql's async per-row API, statements prepared again on every call, owned rows |
| children of a document | 333 µs | 1.37 ms | | as above |
| first page of all documents | 1.18 ms | 4.84 ms | | as above, plus the count |
| breadcrumbs, 64 deep | 306 µs | 824 µs | 90 µs | the recursive CTE is cheap; the rest is per-row overhead |
| **category page** (1 filter, 50 rows) | **124 ms** | **192 ms** | 10 ms by `(key, value)` | see 1 below |
| **two filters, sorted page** | **299 ms** | **484 ms** | | see 1 below |
| property keys (cache hit) | 8.4 µs | 0.3 µs | | the hit clones the cached `Vec`; TS hands out the cached array |
| **grant chain, 64 deep** | **107 ms** | same SQL | <0.1 ms per read | see 2 below |
| **patch properties** | **5.6 ms** | 12.6 ms | 96 µs | see 3 below |
| **append a chat message** | **4.9 ms** | 10.1 ms | 96 µs; 5 µs per row when 50 share a transaction | see 3 below |
| ingest 10k points, 1k per call | 34 ms | 128 ms | | 3.4 µs per point; not a priority |

The core is 1.5 to 6 times faster than TS on every operation but the cached key
list, so the port itself costs nothing. But the same few causes dominate both:

1. **Filtered pages scan every row that has the key, twice.**
   `property_key_canonical_idx` indexes the canonical key but not the value. So
   `category = cat-3` reads all 100k `category` rows, evaluates the
   array-or-text `CASE` on each, then sorts the 10k matches in a temp B-tree.
   The page query cannot stop early, so it costs as much as the `count(*)` that
   runs before it for `total`. Each takes about 55 ms; two filters take 130 ms
   each. The comment that the cost "follows the page" does not hold.
2. **The grant chain's category join picks a bad plan.** It drives from
   `category` through `property_key_value_idx (key, value)`. That reads all 10k
   documents of each category, when it should look up the 65 documents of the
   chain by `property_document_id_key_unique`. That is 95 of the 107 ms. TS runs
   the same join in `readDocumentPermission`, so every document permission check
   in a large categorized space pays it today.
3. **Every transaction opens a connection.** A reused connection commits a small
   transaction in 96 µs, and a batch of 50 rows costs 5 µs per row. The core
   spends 5 ms on the same write: 50 times as much, with batching worth another
   20 times on top.
4. **libsql costs about 5 times the floor on reads** (106 vs 19 µs for a point
   read). Reads are not slow, but this is the overhead every in-memory miss
   pays.

Caveats: the write benches add rows to the bench space, so delete
`core/target/bench-space` to compare runs exactly. TS's property patch also logs
a failed embedding refresh (no native runtime in the script), which inflates it
slightly.

## Each open space owns one in-memory model, read through immutable snapshots

A space's metadata is small next to its content: ids, parents, types, flags,
sequence numbers, properties, grants, categories. For a space of 100k documents
and 1M properties that is in the order of tens of MB. Content (HTML, Y.Doc
state, canvas bases, blobs) stays out of the model and is loaded on demand.

- **One owner (in place).** Every `SpaceStore` of a space, transactions
  included, shares one `Arc<SpaceState>`. The platform keeps only a `Weak` to
  it, so the state lives exactly as long as some store or handle of the space
  does. It has two kinds of slots: *caches*, which can be dropped at any time
  (`invalidate_caches` bumps a generation), and *live* state, which is not in
  the database (change counters, canvas working sets, active runs, maintenance
  times; `clear` on close). What spans spaces, such as the series object cache
  and its byte budget, sits in the platform's `SharedState`.
- **Slots become fields.** Today a slot is found by type (`state.cache::<T>()`:
  a mutex and a `TypeId` lookup per access). That suits ported caches. The
  model, the writer handle and the statement caches become typed fields of
  `SpaceState` instead, read without a lock. The cache slots shrink as phases 3
  and 4 replace what they hold.
- **Snapshots.** Readers take an `Arc<Snapshot>` (an atomic swap, no lock held
  while reading). The writer builds the next snapshot by applying the committed
  change set and swaps it in. A read sees one consistent version.
- **Interning.** Document ids, property keys, user and group ids become dense
  `u32` indices internally; their strings live once in an arena. String ids
  remain the only ids on the wire.
- **Columns, not rows.** Each table is a struct of vectors indexed by those
  `u32`s, laid out for the access pattern that dominates it (next section).

## Layouts follow the questions asked of the data

### Documents: struct of arrays plus a children index

```rust
struct Documents {            // index = DocIdx(u32)
  id:          Vec<StrId>,     // interned string id
  parent:      Vec<DocIdx>,    // NONE = u32::MAX
  doc_type:    Vec<TypeId>,    // u16, interned
  archived:    BitVec,  readonly: BitVec,
  change_seq:  Vec<i64>,  updated_at: Vec<Ms>,  created_at: Vec<Ms>,
  current_rev: Vec<u32>,  published_rev: Vec<u32>,   // 0 = none
  slug:        Vec<StrId>,  created_by: Vec<UserIdx>,
  children:    Csr<DocIdx>,    // offsets + flat child list, rebuilt on structural change
  by_id:       HashMap<StrId, DocIdx>, by_slug: HashMap<StrId, DocIdx>,
}
```

Breadcrumbs, descendants, category listings and the tree are walks over
`parent` and `children`: integer loads, no hashing of strings, no SQL. Live-only
listings filter with the `archived` bitset.

### Properties: one sparse column per key, plus a per-document view

```rust
struct Properties {
  keys:    Interner,                       // canonical key -> KeyIdx
  columns: Vec<Column>,                    // index = KeyIdx
  by_doc:  Csr<(KeyIdx, ValueRef)>,        // a document's properties, contiguous
}
struct Column { docs: Vec<DocIdx>, values: Vec<ValueRef>, kind: Vec<TypeId> }  // sorted by doc
enum ValueRef { Null, Bool(bool), Num(f64), Text(StrId), Date(Ms), Json(BlobRef) }   // 16 bytes
```

Reading a document's properties is one contiguous slice. A filter
(`status = done`, a date window, a range) scans one column and produces a bitset
over documents; filters combine with AND/OR on bitsets; sorting by a property
reads one column. The canonical-key rule that today needs
`property_key_canonical_idx` is applied once, at interning.

### Grants, categories, schedules

| Data | Layout | Serves |
| --- | --- | --- |
| ACL rows | per resource: small vec of (principal, permission, kind, expiry); principals interned | grant chains (walk `parent`, collect), readable-id sets as bitsets |
| Categories | ordered vec, document membership as a bitset per category | sidebar listings without a join |
| Schedules | vec sorted by `next_run_at`; event triggers grouped by topic | "what is due" and "who listens to this topic" as lookups |
| Series catalog | small table; points stay in blob objects as today | ingest routing without a query |
| Content, revisions, chat logs, audit, outbox | not in the model: SQLite and blobs, read on demand, byte-bounded LRU for content | large, append-heavy or rarely re-read |

## Writes are commands applied in batches by one writer per space

SQLite allows one writer anyway; the design makes that explicit and uses it.

- **Writer task per space** owns the write connection (opened once, pragmas
  once, statement cache). Commands arrive on a queue; the writer drains what is
  waiting into one transaction (group commit), up to a size or time budget.
  Series points, run logs, chat appends and property patches stop paying a
  transaction each.
- **Commands are data:** `enum Write { CreateDocument{..}, PatchProperties{..},
  AppendChat{..}, IngestPoints{..}, … }`. Each yields an `Outcome` (new ids,
  change_seq, or a typed error) and contributes to one `ChangeSet`.
- **After commit**, the change set is applied to a copy of the affected columns
  (copy-on-write per table, not the whole model), the new snapshot is published,
  then the same change set goes to the consumer's sink. Nothing reaches readers
  or the sink if the transaction fails.
- **Readers** use a small pool of read connections, also opened once with
  prepared statements, for what is not in the model (content, revisions, logs).
  WAL lets them run beside the writer.
- **Static SQL only:** long id lists bind one JSON array and use
  `json_each(?)`, so every statement is prepared once and cached instead of
  rebuilt per chunk.

> Conditional writes (the `If-Match` / `change_seq` checks) stay in SQL inside
> the batch, so a batch keeps exactly the TS semantics: each command succeeds or
> fails on its own condition.

## The core is the only writer, so the model is the truth once loaded

TS and the core never write the same space database at the same time: the
switch replaces the TS data layer whole. That removes a whole class of
machinery:

- **Load once.** Opening a space reads its metadata tables into the model in a
  few sequential scans. From then on the model is authoritative; no read ever
  checks SQLite for changes.
- **No incremental sync machinery.** No `change_seq` deltas, no delete
  detection, no cross-process cache signals. Every change goes through the
  writer, which updates the model in the same step.

### Foreign writes are not supported, but handled gracefully

Something can still write the file now and then: a CLI or migration run, a
restored backup, a manual SQLite edit, a stray second process. The core must
notice and recover, never serve a stale model silently or overwrite what it
does not know about.

- **Detect cheaply.** `PRAGMA data_version` on the write connection changes only
  when another connection committed. The writer checks it at the start of every
  batch (one call per batch, not per read), and an idle space checks it on a
  slow timer.
- **Recover simply.** On a change: log a warning, drop the space's model and
  reload it from SQLite (the same path as opening the space), then run the
  batch. No deltas: the rare path should be the obviously correct one.
- **Tell consumers.** Publish a `SpaceChange::Reloaded` so realtime clients and
  the search indexer refetch instead of trusting incremental events.
- **Writes stay safe in between.** Conditional writes keep their `change_seq`
  checks in SQL, so a write prepared against a stale model fails its condition
  instead of overwriting a foreign change.
- **In place (06763889, 75ee08cd).** `db::watch` keeps a per-space watch
  connection and reads `data_version` on it before every transaction and cached
  read. `Platform::check_foreign_writes` runs the same check for the consumer's
  idle timer. On a foreign commit the space's caches are dropped and
  `SpaceChange::Reloaded` goes to the sink. A manual `invalidate` (platform,
  store or handle) sends `Reloaded` too. Remote databases are not watched.
- **Its cost today: the crate writes on many connections.** Every transaction
  opens its own connection, so `data_version` moves for the core's own commits
  too. The watch therefore counts its own writes in flight and accepts a blind
  spot: a foreign commit that lands during one of its own writes goes unnoticed
  until the next check. Step 1b removes this. With one write connection per
  space, `data_version` on that connection never moves for the core's own
  commits, so the check becomes a single pragma per batch, with no in-flight
  counter, no extra connection and no blind spot.
- **No exclusive lock.** Holding the file with `locking_mode = EXCLUSIVE` would
  block maintenance tools outright; detection plus reload is preferred. Revisit
  if foreign writes turn out to be accidents worth refusing.
- **Format compatibility still matters once:** at cutover the core opens
  databases and blobs the TS server wrote. The TS-data checks stay the gate for
  that, not for running side by side.

## The API takes and returns plain data in batches

**Already in place:** `platform.space(id)` returns a `SpaceHandle` with 18
domain facades (`space.documents().get(id)`, `space.chat().messages(..)`,
`space.tx(|space| ..)`). Their verbs are fixed (`get`, `list`, `create`,
`update`, `patch`, `set`, `delete`, plus domain verbs). Each facade method calls
one module function. That makes the facades the catalogue for the batch API:
each method becomes a `Query` or `Write` variant with the same name and
arguments, and the facade turns into a batch of one. The handle stays the single
entry point the napi binding wraps.

```rust
let space = platform.space("space_…").await?;

// reads: a batch of queries against one snapshot
let out = space.read(&[
    Query::Document { id: "doc_a".into() },
    Query::Children { parent: Some("doc_a".into()), live: true },
    Query::Filter { rules, sort, page },
])?;                                     // Vec<View>, borrowing the snapshot

// writes: a batch of commands, one transaction
let outcomes = space.write(actor, vec![
    Write::PatchProperties { id, patch, expect: Some(seq) },
    Write::AppendChat { session, messages },
]).await?;                               // Vec<Result<Outcome, WriteError>>
```

- A single read or write is a batch of one; the domain modules each contribute
  `Query`/`Write` variants and their views.
- `Actor { user_id, attribution }` is part of every write, replacing the
  task-local attribution scope.
- `Ms(i64)` is the one time type in memory and on the wire; seconds exist only
  in the column codec.
- Views borrow the snapshot (`&str` into the arena, slices into columns): no
  copies until serialization.
- Content-heavy operations (document content, canvas, blobs, series points) keep
  dedicated async calls, since they do IO by nature.

## The interface map shows what still blocks commands as data

Read from the interface map at 8b6de40e: 1133 public functions, of which the
handle's facades cover 123. These are the shapes that stop a facade method from
becoming a plain `Query` or `Write` value.

| Finding | Where | Adjustment |
| --- | --- | --- |
| Dependencies passed on every call | `runs().create(series, config, ..)`, `search().query(embedder, ..)`, `secrets().set(key, ..)`, `runners().create(key, ..)`, `extensions().list(.., extract)` | Bind them once: the consumer hands `SpaceDeps` (secrets key, embedder, run-log series, run config, manifest extractor) to `Platform::open`, and `SpaceState` holds them. Commands then carry only data, which napi can pass and a queue can hold. |
| Three ways to say "now" | 15 functions take `now`, `now_ms` or `now_secs`, while `preferences().set` calls `time::now_secs()` inside | **Done.** One `time::Clock` on the platform (`Platform::set_clock`); store code reads `s.now_ms()`/`s.now_secs()`, pure helpers take `now_ms`/`now_secs`. Still to come in phase 5: the writer reads it once per batch, so every row of a batch gets the same timestamp in `Ms`. |
| Cache plumbing is public | `document_tree_version/changed`, `property_keys_changed`, `invalidate_mention_cache`, `forget_listing`, `get_run`/`set_run_abort` (synchronous, live state) | **Done.** `pub(crate)`; `get_run`/`set_run_abort` are `runs().active`/`runs().set_abort`, `invalidate_mention_cache` is gone (unused). |
| Writes that cannot fail | 13 functions return `()`: run status, errors, logs, finalize, cancel, resume state, stale-index refresh | Return `Result`. Every `Write` needs its own outcome in the batch. |
| Space operations that take a platform and an id | `run_space_work(platform, space_id, ..)`, `purge_space(platform, space_id)` | **Done.** `SpaceHandle::run_work`/`update`; `Platform::create_space`/`get_space`/`purge_space`. |
| Two public layers, same operations | Facade methods next to the module functions they call | **Done** for the 123 covered functions; tests, benches and the CLI go through the facades. The interface map is now the facade list plus the uncovered module functions, and the source of the `Query`/`Write` variants. |
| Name clashes | The facade `Preferences` vs `user_preferences::Preferences`; `DocumentProperties` in documents and in search | **Done.** `user_preferences::UserPreferences`; search uses `documents::properties::DocumentProperties`. |

None of this needs the in-memory model. It can go in before phase 3 and makes
phase 5 mostly mechanical. The cached key list (8.4 µs per hit against TS's
0.3 µs) belongs here as well: caches hand out `Arc<[T]>`, not clones.

## Crossing into JS once per batch, as bytes

Building JS objects field by field through napi is often the most expensive part
of a call. So:

- One napi call per batch (`read(queries)`, `write(commands)`), not per item.
- Results serialize straight from the borrowed views into one buffer: JSON bytes
  by default, which V8 parses faster than napi can set properties.
- For large listings, an optional columnar result: a string table plus typed
  arrays (`Uint32Array` parents, `Float64Array` timestamps) the frontend can use
  without materialising objects.
- Change sets cross the same way: one buffer per commit to the TS realtime
  layer.

## Plan: remove costs in order of size

Already done and no longer listed: the benchmark harness (22e05850) and
per-space state with foreign-write detection (8b6de40e, 06763889, 75ee08cd).
Rerun `core/benches/space.rs` and `core/benches/ts_baseline.ts` after every
phase and record the numbers in the Measured section.

| Phase | Status |
| --- | --- |
| 1. SQLite fast path (1a query plans, 1b connections, 1c libsql or rusqlite) | **next** |
| 2. Interface cleanup | in progress: 5 of 7 adjustments done |
| 3. Documents and tree in memory | not started |
| 4. Properties in memory | not started |
| 5. Writer and batches | not started |
| 6. napi binding and cutover | not started |

Phases 1 and 2 are independent and need no in-memory model; 3 to 5 build on
both.

- **Phase 1: SQLite fast path.** The largest measured costs (100–300 ms reads,
  5 ms writes), fixed without the in-memory model. One phase, but three steps
  and three commits, in this order, so each benchmark change has one cause.
  - **1a. Query plans.** Both plans exist in TS today.
    - The grant chain's category join drives from the chain's document ids
      (`property_document_id_key_unique`): 107 ms → <1 ms expected.
    - Filters match plain-text values by an index on (canonical key, value);
      only stored arrays take the `json_each` path. The new index is a schema
      change, and TS owns migrations until cutover, so it lands as a TS
      migration first.
    - `total` is counted only when the caller asks for it, or in the same pass
      as the page: one scan instead of two.

    Expected: filtered pages from 124–300 ms to about 10 ms, still
    proportional to the matches until phase 4. The same fixes in the TS server
    are a separate change worth doing before cutover.
  - **1b. Connections and statements.** One write connection and a read pool
    per space, opened once; a prepared-statement cache; `json_each` for id
    lists. Measured: a small write drops from 5 ms to ~0.1 ms. It also reduces
    the foreign-write watch to one pragma on the write connection, with no
    in-flight accounting.
  - **1c. libsql or rusqlite.** Port `Db` for one read and one write path to
    rusqlite and rerun the benches on top of 1a and 1b (see Open questions).
- **Phase 2: Interface cleanup.** The adjustments above. Done: one clock,
  internals `pub(crate)`, module functions behind the facades, space
  operations on the handle and platform, name clashes. Left: bound
  dependencies, `Result` everywhere, caches that hand out `Arc`s instead of
  clones.
- **Phase 3: Documents and tree in memory.** Interner, document columns,
  children CSR, snapshots, loaded once on open. Tree, breadcrumbs and listings
  stop querying. The measured gain on its own is moderate (300 µs → ~µs per tree
  read, and breadcrumbs are already 90 µs in SQL); its value is as the index
  phase 4 needs.
- **Phase 4: Properties in memory.** Columns, per-document view, bitset filters
  and sorts; search keeps SQL only for full text and embeddings. This makes
  filters independent of the match count: one column scan and a 12 KB bitset
  for 100k documents, instead of about 10 ms after phase 1.
- **Phase 5: Writer and batches.** Command queue, group commit, change sets
  applied to snapshots; `read`/`write` batch API over the domain functions.
  Measured: 5 µs per row inside a shared transaction, against 96 µs for a
  transaction each.
- **Phase 6: napi binding and cutover.** Batch calls, buffer results,
  change-set callback. The TS server switches its whole data layer to the core
  in one step; the TS-data checks gate that the core reads every TS-written
  space.

## Open questions

- **libsql or rusqlite locally.** libsql's async API awaits per row over a
  synchronous engine. The benchmarks put the overhead at about 5 times the floor on a
  point read (106 vs 19 µs), so rusqlite with `prepare_cached` on a dedicated
  thread per space is the likely choice for local files, with libsql kept for
  remote databases. To confirm in step 1c: port `Db` for one read and one write
  path, then rerun the benches.
- **Memory ceiling.** The model is resident while a space is open. Is a
  per-space budget (with spill to SQL-only mode for huge spaces) needed, or does
  eviction of idle spaces suffice?
- **Snapshot copy cost.** Copy-on-write per table is simple; persistent
  structures (chunked vectors) avoid copying large columns on every commit.
  Choose after measuring commit rates.
- **Search.** Keep embeddings and full text in SQLite, or move the vector index
  into the model too?
- **Ordering guarantees.** Group commit changes when a single write becomes
  visible (after its batch). Acceptable latency budget per batch?

Sources: `core/src/db/conn.rs`, `core/src/db/store.rs`, `core/src/db/state.rs`,
`core/src/db/watch.rs`, `core/src/space/handle.rs`, `core/src/platform/state.rs`,
`core/src/documents/store.rs`, `core/src/space/change_seq.rs` and the interface
map. Measured costs: `core/benches/space.rs`, `core/benches/ts_baseline.ts`.
