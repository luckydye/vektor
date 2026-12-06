# vektor-core: a data-oriented design

Keep each open space's metadata in memory as compact columns, keep SQLite as the
durable format, and make reads and writes batches of plain data. Hot reads
(tree, properties, filters, grants) then issue no SQL at all, and writes become
fewer, larger transactions.

Status (branch `vektor-core`): per-space state, foreign-write detection, the
filter and grant query plans, and one write connection per space are in place.
The next step is choosing libsql or rusqlite. See
[Plan](#plan-remove-costs-in-order-of-size). Nothing here changes the on-disk
format beyond two indexes, which land as a TS migration.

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
| `SpaceStore::tx` | One transaction per write; nothing groups them | a commit per write |
| `Db::query_*` | libsql's async API awaits each row of a synchronous engine | per-row overhead |
| Row mapping | Every text column becomes an owned `String`; properties become a `serde_json::Map` per document | allocations per field |
| Tree walks | Cached `Vec` of string nodes; each walk rebuilds a `HashMap<&str, …>` parent index | O(n) hashing per listing |
| Filters, breadcrumbs, grants | SQL per request even though the data is small and hot | round trips |
| Caches | Per space in `SpaceState`; reading one locks a type-keyed slot map, and a hit clones what it holds | a lock, a hash lookup and a copy per cache hit |

## Measured: filters follow their matches, writes their transactions

2026-12-06. A generated space of 100k documents (a tree of fan-out 10
plus a 64-deep chain), 10 properties each (1M property rows), 10 categories and
~1k grants. Core: `cargo bench --bench space` (criterion, release + LTO, through
`SpaceHandle`). TS: `core/benches/ts_baseline.ts`, the same operations through
the TS data-layer functions under Bun, on a copy of the same file with the same
indexes. The floor is the statement alone on `bun:sqlite` (a newer SQLite than
libsql's 3.45), prepared, with one reused connection. No `ANALYZE`: real spaces
have no statistics, so neither does the bench. Windows 11, local disk; medians.

| Operation | core | TS | SQLite floor | Where the time goes |
| --- | ---: | ---: | ---: | --- |
| open a document (meta + content) | 45.6 µs | 546 µs | 19 µs | libsql's async per-row API, owned rows |
| children of a document | 217 µs | 1.21 ms | | as above |
| first page of all documents | 949 µs | 4.21 ms | | as above |
| breadcrumbs, 64 deep | 226 µs | 747 µs | 90 µs | the recursive CTE is cheap; the rest is per-row overhead |
| **category page** (1 filter, 50 rows) | **13.5 ms** | 186 ms | 12 ms | see 1 below |
| **two filters, sorted page** | **42.2 ms** | 480 ms | 15 ms | see 1 below |
| property keys (cache hit) | 6.9 µs | 0.3 µs | | the hit clones the cached `Vec`; TS hands out the cached array |
| grant chain, 64 deep | 319 µs | | <0.1 ms per read | |
| patch properties | 0.52 ms | 12.1 ms | 96 µs | see 3 below |
| append a chat message | 104 µs | 10.0 ms | 96 µs; 5 µs per row when 50 share a transaction | see 3 below |
| ingest 10k points, 1k per call | 27.9 ms | 128–233 ms | | 2.8 µs per point; not a priority |

The core is 3 to 100 times faster than TS on every operation but the cached key
list. What is left:

1. **Filtered pages cost what their matches cost.** Each filter reads its
   matches through `property_key_canonical_value_idx` and the page looks each up
   in `document_id_archived_updated_idx`, then sorts them: 10k matches for one
   category. libsql's SQLite 3.45 adds to that. It does not treat the expression
   index as covering, and it intersects two filters through a temp B-tree, so
   two filters take 42 ms where a newer SQLite takes 15 ms. Phase 4 makes
   filters independent of the match count; step 1c recovers the SQLite part.
2. **libsql costs about 2.5 times the floor on reads** (45.6 vs 19 µs for a
   point read). This is the overhead every in-memory miss pays.
3. **Every write is its own transaction.** One commit costs about 100 µs; 50
   rows in one transaction cost 5 µs each. Phase 5 groups them.
4. **TS still runs the old SQL.** The TS server has the new indexes but not the
   new filter and grant queries (`filterConditions.ts`, `readDocumentPermission`),
   so its filters stay slow and every document permission check in a large
   categorized space pays the old category join (about 100 ms). Porting them is
   a separate change worth doing before cutover; after it,
   `property_key_canonical_idx` can go.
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
- **In place.** Each local space has one write connection, and every commit of
  the process goes through it. The writer reads `data_version` on it before
  every write and transaction; cached reads and `Platform::check_foreign_writes`
  (the consumer's idle timer) ask it too, unless a write is running. On a
  foreign commit the space's caches are dropped and `SpaceChange::Reloaded` goes
  to the sink. A manual `invalidate` (platform, store or handle) sends
  `Reloaded` too. Remote databases are not watched.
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

Read from the interface map of the current branch: 1035 public functions, of which
the handle's facades cover 127. These are the shapes that still stop a facade
method from becoming a plain `Query` or `Write` value.

| Finding | Where | Adjustment |
| --- | --- | --- |
| The acting user has no single shape | `created_by: &str`, `user_id: Option<&str>`, `actor_user_id: Option<&str>` or `&str`; absent from `categories().create`, `files().set`, `schedules()`, `secrets().delete`, `extensions().delete` | One `Actor` on every write. |
| Live process state among data operations | `canvas().open/close/working_set` (hands out an `Arc<CanvasWorkingSet>`), `runs().active/set_abort` | A facade of its own, outside the batch catalogue. |
| A missing target is reported three ways | `delete` returns `bool` (documents, categories, secrets) or `()` (files, schedules); `update` returns `Option` (categories) or the value (schedules) | One "not found" outcome. |
| Results are unnamed tuples | `runners().create`, `access().create_share_link/create_token` return pairs; `series().declare` returns `(SeriesRow, bool)`; the audit listings return `(Vec<AuditLog>, Option<String>)` | Named outcome types, so they serialize as fields. |

None of this needs the in-memory model. It can go in before phase 3 and makes
phase 5 mostly mechanical. The cached key list (6.9 µs per hit against TS's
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

Rerun `core/benches/space.rs` and `core/benches/ts_baseline.ts` after every
phase and record the numbers in the Measured section.

| Phase | Status |
| --- | --- |
| 1. libsql or rusqlite | **next** |
| 2. Interface cleanup | in progress |
| 3. Documents and tree in memory | not started |
| 4. Properties in memory | not started |
| 5. Writer and batches | not started |
| 6. napi binding and cutover | not started |

Phases 1 and 2 are independent and need no in-memory model; 3 to 5 build on
both.

- **Phase 1: libsql or rusqlite.** Port `Db` for one read and one write path to
  rusqlite with a current bundled SQLite and rerun the benches (see Open
  questions). Three findings argue for it: libsql's SQLite 3.45 plans the
  two-filter page at 42 ms where a newer one needs 15 ms, its async API costs
  2.5 times the floor per point read, and it crashed natively (access
  violation) after a few thousand transactions while each opened its own
  connection, which one write connection now avoids rather than fixes.
- **Phase 2: Interface cleanup.** The adjustments above: one actor shape, live
  state apart, one not-found outcome, named outcomes, caches that hand out
  `Arc`s instead of clones.
- **Phase 3: Documents and tree in memory.** Interner, document columns,
  children CSR, snapshots, loaded once on open. Tree, breadcrumbs and listings
  stop querying. The measured gain on its own is moderate (200 µs → ~µs per tree
  read, and breadcrumbs are already 90 µs in SQL); its value is as the index
  phase 4 needs.
- **Phase 4: Properties in memory.** Columns, per-document view, bitset filters
  and sorts; search keeps SQL only for full text and embeddings. This makes
  filters independent of the match count: one column scan and a 12 KB bitset
  for 100k documents, instead of 13–42 ms today.
- **Phase 5: Writer and batches.** Command queue, group commit, change sets
  applied to snapshots; `read`/`write` batch API over the domain functions.
  The writer reads the clock once per batch, so every row of a batch gets the
  same timestamp. Measured: 5 µs per row inside a shared transaction, against 96 µs for a
  transaction each.
- **Phase 6: napi binding and cutover.** Batch calls, buffer results,
  change-set callback. The TS server switches its whole data layer to the core
  in one step; the TS-data checks gate that the core reads every TS-written
  space.

## Open questions

- **libsql or rusqlite locally.** libsql's async API awaits per row over a
  synchronous engine, about 2.5 times the floor on a point read (45.6 vs
  19 µs), and bundles SQLite 3.45. rusqlite with `prepare_cached` on a dedicated
  thread per space is the likely choice for local files, with libsql kept for
  remote databases. To confirm in phase 1.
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
