# vektor-core Post-Cutover Architecture TODOs

Follow-up architecture work now that `server/src/db/space/*` has moved into `server/src/core/*` and calls `core/` through `server/native/core`.

## Success Criteria

We are done when all five are true:
- **No persisted IO in TS (space data):** TS code does not touch persisted space storage IO directly (space SQLite, uploads/blobs, transforms, job cache). Global `auth.db` belongs to auth and stays in TS.
- **API access exclusively in TS routing:** All HTTP/API access control and routing is handled exclusively by `server/src/api/routes/`.
- **Rust core owns all persisted data:** `core/` hands all data from any persisted storage (DB + blobs) to the TS server.
- **Policy & role enforcement exclusively in TS:** `core/` has no concept of permissions, roles, features, or auth policy — it only stores/queries/filters data requested by the TS server.
- **Scheduling exclusively in TS — core is stateless (apart from data caching):** `core/` runs no background schedulers, timers, or live execution registries (`space_work.rs`, live `active_runs` / abort handles in `run_store.rs`, background `tokio::spawn` tasks); it only stores/queries schedule data and caches data.

---

## 1. Replace Old TS Subsystems with Rust Core Equivalents

Retire the remaining parallel TS implementations that duplicate `core/` and sit between API routes and Rust core.

- [x] **Time-series engine (`server/src/series/` → `core/src/series/`):**
  - Replaced TS blob storage, object codec, predicate/filter evaluation, query execution, and in-memory LRU cache with Rust core dispatch calls (`series.readPoints`, `series.query`, `series.ingest`).
  - Kept only HTTP/route glue and shared types in TS.
- [x] **Canvas storage (`server/src/core/canvasSnapshot.ts` → `core/src/canvas/`):**
  - Routed cold `readCanvasSnapshot` directly to Rust (`canvas.readSnapshot`) when no live working set is open; durable canvas operations (`storeContent`, `migrate`, `baseKey`, `commitBaseKey`, `garbage`, `readSnapshot`) now live in `core/src/canvas/`.
  - Moved live canvas working sets (`canvasStore.ts`) out of `db/space/` into `server/src/realtime/canvasStore.ts` (further sync-engine boundary work tracked in §3).
- [x] **Document codec & serialization (`server/src/documents/` → `core/src/documents/`):**
  - Replaced the JS Web Worker serialization pool (`serializationPool.ts`, `serializationWorker.ts`, `serializationWorkerEmbed.ts`, and `build.ts` worker bundling) with Rust `yrs` N-API functions (`serializeDoc`, `deserializeDoc`) running on tokio's blocking thread pool.
  - Remaining files in `server/src/documents/` (`schema/*`, `properties.ts`, `types.ts`, `address.ts`, `icons.ts`, `templates.ts`, `title.ts`, `categorySort.ts`, `blockMerge.ts`) are shared with the frontend/editor/realtime Yjs rooms.
- [x] **Search (`server/src/search/` → `core/src/search/`):**
  - Routed `updateDocumentEmbedding` and `rebuildSearchIndex` directly to Rust core (`search.updateDocumentEmbedding`, `search.rebuild`) and removed unused TS index-source/serialization helpers; kept `crossSpace.ts`, frontend `query.ts`, and host embedder wiring in TS. (`server/src/search/ranking.ts` is unused in `server/src/` and only referenced by `server/test/search-ranking.spec.ts`.)
- [x] **Retire ad-hoc `server/src/db/space/*` wrappers:**
  - Added compile-time `CoreMethodMap` ([methods.ts](file:///Users/tihav/source/vektor/server/src/core/methods.ts)), shared timestamp/error codecs ([codec.ts](file:///Users/tihav/source/vektor/server/src/core/codec.ts), [errors.ts](file:///Users/tihav/source/vektor/server/src/core/errors.ts)), and typed `invoke`/`coreTx` in [client.ts](file:///Users/tihav/source/vektor/server/src/core/client.ts).
  - Moved all 26 space core modules into `server/src/core/*`, moved `canvasStore.ts` → `server/src/realtime/canvasStore.ts` and `aiConfig.ts` → `server/src/integrations/aiConfig.ts`, rewrote all 115 importing files, and removed `server/src/db/space/`.

---

## 2. Clean Up the Core vs. Application ACL / Policy Boundary

**Principle:** `core/` is responsible for storing grants and filtering queries (e.g. document/search/category reads scoped by caller-provided visibility/filter inputs). The **consuming application (`server/`)** is responsible for defining authorization policies (what roles/features exist, default feature mappings, delegation rules, credential/guard rules).

- [x] **Audit & prune `core/src/acl/` and dead ported modules:**
  - Removed hardcoded delegation policy (`core/src/acl/role_writes.rs`), app error types (`core/src/acl/errors.rs`), and hardcoded role→feature defaults (`default_features`, `resolve_feature`, `can_*` helpers) from `core/src/acl/permissions.rs`.
  - Removed 12 additional dead ported modules from `core/src/` (`documents/{edit,workflow_inputs,address,title,icons,templates}.rs`, `jobs/{output_blobs,job_token,cron_scheduler,workflow_runs}.rs`, `search/cross_space.rs`, `ai/system_prompt.rs`) and all 22 unused dispatch methods from `server/native/core/src/dispatch/*.rs` + `server/src/core/methods.ts`.
- [x] **Separate remaining mechanism from policy:**
  - Removed `Permission` enum, role levels, `strongest_grant`, `meets_permission_level`, and `best_acl_entry` from `core/src/acl/permissions.rs` and `core/src/acl/store.rs`.
  - Moved `listDocumentAccess` strongest-grant resolution into TS (`server/src/acl/store.ts`); `core/` now only stores/queries raw `acl` rows and filters by caller-provided IDs.
- [x] **Make `core/` stateless & route persisted blob/cache IO through `core/`:**
  - Removed `core/src/platform/space_work.rs`, `RunAbort` / `set_run_abort` in `core/src/jobs/run_store.rs`, `schedule_document_search_refresh` in `core/src/search/indexing.rs`, and `queue_transform_purge` background spawn in `core/src/files/transforms.rs`.
  - Exposed `blob*` and `jobCache*` N-API methods on `CorePlatform` (`server/native/core/src/platform.rs`), added `server/src/core/blobStore.ts`, switched `platform/bun/index.ts` to route all `blobStore`, `transformCache`, and `jobCache` IO through Rust `core/`, and deleted `server/src/platform/bun/jobCacheStore.ts`.
- [x] **Files and git repositories (`server/src/files/`, `server/src/git/` → `core/src/files/`, `core/src/git/`):**
  - Blob bodies stream both ways across N-API (`server/native/core/src/body.rs`, `server/src/core/streams.ts`).
  - Storing an upload (hash, text, dimensions, index), deleting one and serving image transforms are single core calls; 3D model previews stay in TS because the canvas renderer does.
  - Repository state, packs, LFS objects, commits, browsing and smart HTTP live in `core/src/git/`; TS keeps access control, the LFS batch protocol and preview tokens.

---

## 3. Clear Boundary Between Persisted Storage and Sync Engine (Real-Time Editing)

- [x] **Define the storage ↔ sync-engine contract:**
  - Added [server/src/realtime/storage.ts](file:///Users/tihav/source/vektor/server/src/realtime/storage.ts) (`SyncStorage` port + `syncStorage` adapter) as the single boundary between `server/src/realtime/` and `#core/*` / `#series/*`.
  - Routed `yjsRooms.ts`, `canvasRooms.ts`, `canvasStore.ts`, `yjsConnection.ts`, `websocket.ts`, and `subscriptions.ts` exclusively through `syncStorage`.
- [x] **Remove `core/` → `realtime/` reverse dependencies:**
  - Removed `#realtime/canvasStore.ts` imports from `server/src/core/canvasSnapshot.ts` and `server/src/core/documents.ts` so storage never depends on live editing.
  - Added `readLiveCanvasSnapshot` in `server/src/realtime/canvasStore.ts` for live-overlay reads in routes, agent, and Yjs rooms.
- [x] **Per-space isolation & change propagation:**
  - Added [server/src/realtime/spaceSync.ts](file:///Users/tihav/source/vektor/server/src/realtime/spaceSync.ts) (`SpaceSync` per-space container + `evictSpaceSync`) owning all live `yRooms`, `canvasRooms`, `canvasWorkingSets`, `canvasFlushListeners`, catch-up `history`, and debounced `pendingEvents`/`debounceTimer`, wired into `yjsRooms.ts`, `canvasRooms.ts`, `canvasStore.ts`, `changeLog.ts`, and `events.ts`.
  - Decoupled `realtime/events.ts` from `#acl/events.ts` via `setAuthorizationChangeHandler` (wired in `platform/bun/index.ts` alongside `setCoreChangeHandler`).

---

## 4. Extract "Agent" into Its Own Library Consumed by Vektor

Move `server/src/agent/` (~32 files, ~9.3k lines) into a workspace package (e.g. `packages/agent`, matching `packages/canvas` in root `package.json`).

- [ ] **Inventory and invert `server/` dependencies:**
  - `server/src/agent/` currently reaches directly into `#db/` (20), `#api/` (13), `#platform/` (10), `#runners/` (9), `#acl/` (8), `#utils/` (7), `#realtime/` (6), `#jobs/` (6), `#observability/` (5), `#files/` (4), `#core/` (3), `#integrations/` (2), `#extensions/` (2), `#canvas/` (2).
  - Define an explicit host/context interface injected by `server/` (chat-session & document/canvas ports, LLM provider client, realtime event emitter, runner/job execution port, file/blob access, logger/tracer).
- [ ] **Break the `agent` ↔ `jobs`/`runners` circular dependency:**
  - `agent/` imports `jobs/` & `runners/`, while `jobs/` & `runners/` import `agent/` (`agentCapability.ts`, `runners/agents.ts`, `runners/chat.ts`).
  - Extract shared contracts or inject capabilities so neither package depends on `server/` internals or forms a cycle.
- [ ] **Package setup & wiring:**
  - Create the package under `packages/` and register it in root `package.json` `workspaces`.
  - Move the agent loop, chat turn orchestration, tools, subagents/ACP, comment replies, event triggers, and shell snapshot logic into the package; keep thin route adapters and host wiring in `server/`.

---

## 5. Extract "Jobs & Runners" into Its Own Library Consumed by Vektor

Move `server/src/jobs/` (~17 files, ~2.7k lines) and `server/src/runners/` (~6 files, ~0.7k lines) into a workspace package (e.g. `packages/jobs` or `packages/runners`) consumed by `server/`.

- [ ] **Inventory and invert `server/` dependencies:**
  - `server/src/jobs/` and `server/src/runners/` currently import `#platform/` (15), `#db/` (12), `#acl/` (9), `#utils/` (5), `#config` (5), `#agent/` (5), `#realtime/` (3), `#observability/` (3), `#files/` (2), `#notifications/` (1), `#documents/` (1), `#core/` (1).
  - Define explicit host ports for run/schedule/step-cache persistence (backed by `core/`), blob/artifact storage, JS VM execution (`JobVm`), capability providers (including optional agent capability), realtime run-status events, and job-token/auth verification.
- [ ] **Isolate live run registry, scheduler & runner protocol:**
  - Keep `activeRuns` (`runStore.ts`), workflow execution (`workflowRuns.ts`, `jobs/runtime/*`), cron scheduling (`cronScheduler.ts`), and runner routing/protocol (`runners/*`) self-contained inside the package.
  - Keep `server/src/platform/spaceWork.ts` and API routes (`jobs-run.ts`, `workflow-*.ts`, `runner*.ts`, `runs/call.ts`) as thin adapters into the package.
- [ ] **Package setup & wiring:**
  - Create the package under `packages/` and register it in root `package.json` `workspaces`.
  - Wire platform adapters (`BoaJobVm`, `diskJobCacheStore`, `core/` persistence, `agent` capability) from `server/`.
