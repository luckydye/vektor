//! Workflow run state: active runs in memory, persisted runs as hidden, readonly
//! child documents of their workflow document. Port of `server/src/jobs/runStore.ts`.
//!
//! Deviations from the TS, all because the crate has no executor, timers or realtime:
//! * Persistence is awaited inline instead of queued on a per-run write chain;
//!   callers that want the TS behaviour spawn the call. Ordering is the caller's await order.
//! * Log lines are flushed when `log_flush_lines` is reached and by an explicit
//!   [`flush_run_logs`] / [`drain_run_logs`]; the interval timer belongs to the executor.
//! * No `emitRunChanged` (realtime; the TS sends `{ kind: "workflow_run_changed",
//!   runId, documentId, status }` on the run's and the runs topic, which a
//!   consumer can build from [`RunState`]). No `ensureSpaceRecovered` in-flight promise
//!   sharing (recovery is idempotent).
//! * Series operations (`declareSeries`, `ingestPoints`) are behind [`RunLogSeries`];
//!   [`CatalogRunLogSeries`] is the real one, over `crate::series`.
//! * `clearRunStoreForTests` (uses `deleteDocument`) is not ported.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use serde::Serialize;
use serde_json::{json, Map, Value};

use super::workflow_artifacts::{write_workflow_artifact, WorkflowArtifactKind};
use crate::db::cursor::{
    decode_seek_cursor, encode_seek_cursor, seek_before, split_page, CursorId, SeekCursor,
    DEFAULT_PAGE_LIMIT,
};
use crate::db::{and_conditions, create_id, IdType, SpaceStore};

use crate::space::change_seq::{property_keys_changed, touch_document, DocumentWriteValues};
use crate::params;
use crate::Result;
use crate::wire;
use crate::time;

use crate::documents::store::assert_document_can_parent;
use crate::documents::types::WORKFLOW_RUN_DOCUMENT_TYPE;

pub const RUN_STORE_RECOVERY_ERROR: &str = "Workflow process restarted before this run completed";

const MAX_STRING_CHARS: usize = 2_000;
const MAX_ARRAY_ITEMS: usize = 20;
const MAX_OBJECT_ENTRIES: usize = 20;
const REDACTED_VALUE: &str = "[redacted]";
const RUN_LIST_RECOVERY_PAGE_SIZE: i64 = 200;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum RunStatus {
    Pending,
    Running,
    Completed,
    Failed,
    Cancelled,
}

impl RunStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            RunStatus::Pending => "pending",
            RunStatus::Running => "running",
            RunStatus::Completed => "completed",
            RunStatus::Failed => "failed",
            RunStatus::Cancelled => "cancelled",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "pending" => Some(RunStatus::Pending),
            "running" => Some(RunStatus::Running),
            "completed" => Some(RunStatus::Completed),
            "failed" => Some(RunStatus::Failed),
            "cancelled" => Some(RunStatus::Cancelled),
            _ => None,
        }
    }

    fn is_active(self) -> bool {
        matches!(self, RunStatus::Pending | RunStatus::Running)
    }
}

/// Requests an executing run to stop.
#[derive(Clone)]
pub struct RunAbort(pub Arc<dyn Fn() + Send + Sync>);

impl std::fmt::Debug for RunAbort {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("RunAbort")
    }
}

/// Timestamps are Unix milliseconds (JS `Date`).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunState {
    pub status: RunStatus,
    pub space_id: String,
    /// Parent workflow document id.
    pub document_id: String,
    pub initiated_by_user_id: Option<String>,
    pub source_extension_id: Option<String>,
    pub runtime_inputs: Map<String, Value>,
    pub result_artifact_path: Option<String>,
    pub error: Option<String>,
    pub started_at: Option<i64>,
    pub completed_at: Option<i64>,
    pub created_at: i64,
    #[serde(skip)]
    pub abort: Option<RunAbort>,
}

/// One `workflow.log` point.
#[derive(Debug, Clone, Serialize)]
pub struct RunLogPoint {
    pub ts: i64,
    #[serde(rename = "type")]
    pub kind: &'static str,
    pub fields: RunLogFields,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunLogFields {
    pub level: String,
    pub message: String,
    pub run_id: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RunLogLevel {
    Info,
    Error,
}

/// `WORKFLOW_LOG_FLUSH_LINES` / `WORKFLOW_LOG_RETENTION_DAYS` (already resolved by `positiveIntSetting`).
#[derive(Debug, Clone, Copy)]
pub struct RunStoreConfig {
    pub log_flush_lines: usize,
    pub log_retention_days: i64,
}

impl Default for RunStoreConfig {
    fn default() -> Self {
        Self { log_flush_lines: 500, log_retention_days: 30 }
    }
}

/// The run log series: `declareSeries` and `ingestPoints` of the series port.
#[async_trait]
pub trait RunLogSeries: Send + Sync {
    /// Declare the `log` series `name` of `document_id` (idempotent).
    async fn declare_log_series(
        &self,
        s: &SpaceStore,
        name: &str,
        document_id: &str,
        retention_days: i64,
        created_by: &str,
    ) -> Result<()>;

    async fn ingest_points(&self, s: &SpaceStore, name: &str, points: &[RunLogPoint])
        -> Result<()>;
}

/// [`RunLogSeries`] over the series port: `declareSeries` of `series/catalog.ts`
/// and `ingestPoints` of `events/events.ts`, as the TS run store calls them.
#[derive(Debug, Clone, Copy, Default)]
pub struct CatalogRunLogSeries;

#[async_trait]
impl RunLogSeries for CatalogRunLogSeries {
    async fn declare_log_series(
        &self,
        s: &SpaceStore,
        name: &str,
        document_id: &str,
        retention_days: i64,
        created_by: &str,
    ) -> Result<()> {
        crate::series::catalog::declare_series(
            s,
            &crate::series::catalog::SeriesDeclaration {
                name: name.to_owned(),
                kind: "log".to_owned(),
                document_id: Some(document_id.to_owned()),
                window_seconds: None,
                retention_days: Some(retention_days),
                compact_after_segments: None,
                created_by: created_by.to_owned(),
            },
        )
        .await?;
        Ok(())
    }

    async fn ingest_points(&self, s: &SpaceStore, name: &str, points: &[RunLogPoint]) -> Result<()> {
        let points: Vec<Value> =
            points.iter().map(serde_json::to_value).collect::<std::result::Result<_, _>>()?;
        crate::series::events::ingest_points(s, name, &points).await?;
        Ok(())
    }
}

/// `workflowRunSeriesName`.
pub fn workflow_run_series_name(run_id: &str) -> String {
    format!("workflow-run:{run_id}")
}

// ---------------------------------------------------------------------------
// In-memory state
// ---------------------------------------------------------------------------

fn active_runs() -> &'static Mutex<HashMap<String, RunState>> {
    static ACTIVE: OnceLock<Mutex<HashMap<String, RunState>>> = OnceLock::new();
    ACTIVE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn pending_logs() -> &'static Mutex<HashMap<String, Vec<RunLogPoint>>> {
    static PENDING: OnceLock<Mutex<HashMap<String, Vec<RunLogPoint>>>> = OnceLock::new();
    PENDING.get_or_init(|| Mutex::new(HashMap::new()))
}

fn recovered_spaces() -> &'static Mutex<HashSet<String>> {
    static RECOVERED: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
    RECOVERED.get_or_init(|| Mutex::new(HashSet::new()))
}

/// Resolves once the run is no longer active, or after `timeout_ms`.
/// The TS waits on an event; this polls.
pub async fn wait_for_run_settled(run_id: &str, timeout_ms: u64) {
    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
    loop {
        let active = active_runs().lock().expect("runs poisoned").contains_key(run_id);
        if !active || Instant::now() >= deadline {
            return;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

// ---------------------------------------------------------------------------
// Summaries (what is persisted of inputs and errors)
// ---------------------------------------------------------------------------

fn is_secret_key(key: &str) -> bool {
    let key = key.to_lowercase();
    ["key", "token", "secret", "password", "authorization", "cookie"]
        .iter()
        .any(|needle| key.contains(needle))
}

pub fn summarize_string(value: &str) -> String {
    let length = value.encode_utf16().count();
    if length <= MAX_STRING_CHARS {
        return value.to_owned();
    }
    format!(
        "{}…(truncated {} chars)",
        wire::slice_utf16(value, MAX_STRING_CHARS),
        length - MAX_STRING_CHARS
    )
}

pub fn summarize_value(value: &Value, depth: usize) -> Value {
    match value {
        Value::Null | Value::Bool(_) | Value::Number(_) => value.clone(),
        Value::String(s) => Value::String(summarize_string(s)),
        Value::Array(items) => {
            if depth >= 2 {
                return json!({ "kind": "array", "length": items.len() });
            }
            let summarized: Vec<Value> = items
                .iter()
                .take(MAX_ARRAY_ITEMS)
                .map(|item| summarize_value(item, depth + 1))
                .collect();
            if items.len() > MAX_ARRAY_ITEMS {
                json!({
                    "kind": "array",
                    "length": items.len(),
                    "items": summarized,
                    "truncatedItems": items.len() - MAX_ARRAY_ITEMS,
                })
            } else {
                Value::Array(summarized)
            }
        }
        Value::Object(record) => {
            if depth >= 2 {
                let keys: Vec<Value> = record
                    .keys()
                    .take(MAX_OBJECT_ENTRIES)
                    .map(|k| Value::String(k.clone()))
                    .collect();
                return json!({
                    "kind": "object",
                    "keys": keys,
                    "truncatedKeys": record.len().saturating_sub(MAX_OBJECT_ENTRIES),
                });
            }
            let mut summary = Map::new();
            for (index, (key, entry)) in record.iter().enumerate() {
                if index >= MAX_OBJECT_ENTRIES {
                    summary.insert(
                        "__truncatedKeys".to_owned(),
                        json!(record.len() - MAX_OBJECT_ENTRIES),
                    );
                    break;
                }
                let summarized = if is_secret_key(key) {
                    Value::String(REDACTED_VALUE.to_owned())
                } else {
                    summarize_value(entry, depth + 1)
                };
                summary.insert(key.clone(), summarized);
            }
            Value::Object(summary)
        }
    }
}

pub fn summarize_record(value: &Map<String, Value>) -> Map<String, Value> {
    match summarize_value(&Value::Object(value.clone()), 0) {
        Value::Object(map) => map,
        _ => Map::new(),
    }
}

fn parse_inputs(value: Option<&str>) -> Map<String, Value> {
    summarize_record(&wire::parse_object(value))
}

fn parse_date(value: Option<&str>) -> Option<i64> {
    value.filter(|v| !v.is_empty()).and_then(time::parse_iso_ms)
}

// ---------------------------------------------------------------------------
// Document representation
// ---------------------------------------------------------------------------

const PROP_STATUS: &str = "_workflowRunStatus";
const PROP_INITIATED_BY: &str = "_workflowRunInitiatedByUserId";
const PROP_SOURCE_EXTENSION: &str = "_workflowRunSourceExtensionId";
const PROP_RUNTIME_INPUTS: &str = "_workflowRunRuntimeInputs";
const PROP_RESULT_ARTIFACT: &str = "_workflowRunResultArtifactPath";
const PROP_ERROR: &str = "_workflowRunError";
const PROP_STARTED_AT: &str = "_workflowRunStartedAt";
const PROP_COMPLETED_AT: &str = "_workflowRunCompletedAt";

struct RunDocument {
    doc_type: Option<String>,
    parent_id: Option<String>,
    /// Unix seconds.
    created_at: i64,
    properties: HashMap<String, String>,
}

async fn load_run_document(s: &SpaceStore, id: &str) -> Result<Option<RunDocument>> {
    let row = s
        .db
        .query_opt(
            "SELECT type, parent_id, created_at FROM document WHERE id = ?",
            params![id],
            |r| Ok((r.opt_string(0)?, r.opt_string(1)?, r.ts(2)?)),
        )
        .await?;
    let Some((doc_type, parent_id, created_at)) = row else {
        return Ok(None);
    };
    let props = s
        .db
        .query_all(
            "SELECT key, value FROM property WHERE document_id = ?",
            params![id],
            |r| Ok((r.string(0)?, r.string(1)?)),
        )
        .await?;
    Ok(Some(RunDocument { doc_type, parent_id, created_at, properties: props.into_iter().collect() }))
}

fn deserialize_run(doc: &RunDocument) -> Option<RunState> {
    if doc.doc_type.as_deref() != Some(WORKFLOW_RUN_DOCUMENT_TYPE) {
        return None;
    }
    let parent_id = doc.parent_id.clone().filter(|p| !p.is_empty())?;
    let get = |key: &str| doc.properties.get(key).map(String::as_str);
    let non_empty = |key: &str| get(key).filter(|v| !v.is_empty()).map(str::to_owned);
    let status = get(PROP_STATUS).filter(|v| !v.is_empty()).and_then(RunStatus::parse)?;

    Some(RunState {
        status,
        space_id: String::new(),
        document_id: parent_id,
        initiated_by_user_id: non_empty(PROP_INITIATED_BY),
        source_extension_id: non_empty(PROP_SOURCE_EXTENSION),
        runtime_inputs: parse_inputs(get(PROP_RUNTIME_INPUTS)),
        result_artifact_path: non_empty(PROP_RESULT_ARTIFACT),
        error: non_empty(PROP_ERROR),
        started_at: parse_date(get(PROP_STARTED_AT)),
        completed_at: parse_date(get(PROP_COMPLETED_AT)),
        created_at: doc.created_at * 1000,
        abort: None,
    })
}

/// (key, value, type) of every property a run writes.
fn run_properties(run: &RunState) -> Vec<(&'static str, String, &'static str)> {
    vec![
        (PROP_STATUS, run.status.as_str().to_owned(), "workflow-run-status"),
        (PROP_INITIATED_BY, run.initiated_by_user_id.clone().unwrap_or_default(), "user-id"),
        (PROP_SOURCE_EXTENSION, run.source_extension_id.clone().unwrap_or_default(), "extension-id"),
        (
            PROP_RUNTIME_INPUTS,
            serde_json::to_string(&Value::Object(summarize_record(&run.runtime_inputs)))
                .unwrap_or_else(|_| "{}".to_owned()),
            "json",
        ),
        (PROP_RESULT_ARTIFACT, run.result_artifact_path.clone().unwrap_or_default(), "artifact-key"),
        (PROP_ERROR, run.error.clone().unwrap_or_default(), "text"),
        (PROP_STARTED_AT, run.started_at.map(time::iso_from_ms).unwrap_or_default(), "datetime"),
        (PROP_COMPLETED_AT, run.completed_at.map(time::iso_from_ms).unwrap_or_default(), "datetime"),
    ]
}

async fn write_run_to_document(s: &SpaceStore, run_id: &str, run: &RunState) -> Result<()> {
    let now = time::now_ms() / 1000;
    // `touchDocument(.., { updatedAt }, undefined, type = workflow-run)`.
    touch_document(
        s,
        run_id,
        DocumentWriteValues { updated_at: Some(now), ..Default::default() },
        None,
        Some(("document.type = ?".to_owned(), params![WORKFLOW_RUN_DOCUMENT_TYPE])),
    )
    .await?;

    for (key, value, kind) in run_properties(run) {
        s.db.execute(
            "INSERT INTO property (id, document_id, key, value, type, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?) \
             ON CONFLICT (document_id, key) DO UPDATE SET value = excluded.value, type = excluded.type, updated_at = excluded.updated_at",
            params![create_id(IdType::Property), run_id, key, value, kind, now, now],
        )
        .await?;
    }
    property_keys_changed(&s.space_id);
    Ok(())
}

/// Persist, logging nothing on failure (the TS warns and carries on).
async fn persist_run_to_document(s: &SpaceStore, run_id: &str, run: &RunState) {
    let id = run_id.to_owned();
    let run = run.clone();
    let _ = s.tx(|tx| async move { write_run_to_document(&tx, &id, &run).await }).await;
}

// ---------------------------------------------------------------------------
// Listing
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Default)]
pub struct ListStoredRunsOptions {
    pub document_id: Option<String>,
    pub cursor: Option<String>,
    pub limit: Option<i64>,
}

#[derive(Debug, Clone)]
pub struct RunPage {
    pub runs: Vec<(String, RunState)>,
    pub next_cursor: Option<String>,
}

async fn list_stored_runs(s: &SpaceStore, options: &ListStoredRunsOptions) -> Result<RunPage> {
    let mut conditions = vec![("type = ?".to_owned(), params![WORKFLOW_RUN_DOCUMENT_TYPE])];
    if let Some(document_id) = options.document_id.as_deref().filter(|d| !d.is_empty()) {
        conditions.push(("parent_id = ?".to_owned(), params![document_id]));
    }
    // The cursor carries milliseconds; the column holds seconds.
    let position = options.cursor.as_deref().and_then(|c| decode_seek_cursor(c, false));
    if let Some(SeekCursor { t, id: CursorId::Text(id) }) = position {
        conditions.push(seek_before("created_at", "id", t.div_euclid(1000), id));
    }
    let limit = options.limit.map_or(DEFAULT_PAGE_LIMIT, |l| l.max(0) as usize);
    let (where_sql, values) = and_conditions(conditions);
    let sql = format!(
        "SELECT id, created_at FROM document WHERE {where_sql} ORDER BY created_at DESC, id DESC LIMIT {}",
        limit + 1
    );
    let rows: Vec<(String, i64)> = s
        .db
        .query_all(&sql, values, |r| Ok((r.string(0)?, r.ts(1)?)))
        .await?;
    let (page, next_cursor) = split_page(rows, limit, |(id, created_at): &(String, i64)| {
        encode_seek_cursor(created_at * 1000, &CursorId::Text(id.clone()))
    });

    let mut runs = Vec::new();
    for (id, _) in page {
        if let Some(doc) = load_run_document(s, &id).await? {
            if let Some(mut run) = deserialize_run(&doc) {
                run.space_id = s.space_id.clone();
                runs.push((id, run));
            }
        }
    }
    Ok(RunPage { runs, next_cursor })
}

#[derive(Debug, Clone, Default)]
pub struct ListRunsOptions {
    pub source_extension_id: Option<String>,
    pub document_id: Option<String>,
    pub cursor: Option<String>,
    pub limit: Option<i64>,
}

/// Cursor-paginated run history for a space, newest first, with in-memory state
/// overlaid for runs whose latest fields are not persisted yet.
pub async fn list_runs(s: &SpaceStore, options: &ListRunsOptions) -> Result<RunPage> {
    let stored = list_stored_runs(
        s,
        &ListStoredRunsOptions {
            document_id: options.document_id.clone(),
            cursor: options.cursor.clone(),
            limit: options.limit,
        },
    )
    .await?;

    let merged: Vec<(String, RunState)> = {
        let active = active_runs().lock().expect("runs poisoned");
        stored
            .runs
            .into_iter()
            .map(|(id, run)| match active.get(&id) {
                Some(live) if live.space_id == s.space_id => (id, live.clone()),
                _ => (id, run),
            })
            .collect()
    };
    let runs = match options.source_extension_id.as_deref().filter(|e| !e.is_empty()) {
        Some(extension) => merged
            .into_iter()
            .filter(|(_, run)| run.source_extension_id.as_deref() == Some(extension))
            .collect(),
        None => merged,
    };
    Ok(RunPage { runs, next_cursor: stored.next_cursor })
}

/// Newest run for a document: a bounded lookup, not a full history scan.
pub async fn get_latest_run_id_for_doc(s: &SpaceStore, document_id: &str) -> Result<Option<String>> {
    let stored = list_stored_runs(
        s,
        &ListStoredRunsOptions {
            document_id: Some(document_id.to_owned()),
            cursor: None,
            limit: Some(1),
        },
    )
    .await?;
    let mut latest_id = stored.runs.first().map(|(id, _)| id.clone());
    let mut latest_created_at = stored.runs.first().map(|(_, run)| run.created_at);

    let active = active_runs().lock().expect("runs poisoned");
    for (run_id, run) in active.iter() {
        if run.space_id != s.space_id || run.document_id != document_id {
            continue;
        }
        if latest_created_at.map_or(true, |at| run.created_at > at) {
            latest_id = Some(run_id.clone());
            latest_created_at = Some(run.created_at);
        }
    }
    Ok(latest_id)
}

pub async fn get_run_for_read(s: &SpaceStore, run_id: &str) -> Result<Option<RunState>> {
    {
        let active = active_runs().lock().expect("runs poisoned");
        if let Some(run) = active.get(run_id) {
            if run.space_id == s.space_id {
                return Ok(Some(run.clone()));
            }
        }
    }
    let Some(doc) = load_run_document(s, run_id).await? else {
        return Ok(None);
    };
    Ok(deserialize_run(&doc).map(|mut run| {
        run.space_id = s.space_id.clone();
        run
    }))
}

/// Synchronous read of an active run, used exclusively by the executor.
pub fn get_run(run_id: &str) -> Option<RunState> {
    active_runs().lock().expect("runs poisoned").get(run_id).cloned()
}

// ---------------------------------------------------------------------------
// Recovery
// ---------------------------------------------------------------------------

async fn recover_space(s: &SpaceStore) -> Result<()> {
    let recovered_at = time::now_ms();
    let mut cursor: Option<String> = None;
    loop {
        let page = list_stored_runs(
            s,
            &ListStoredRunsOptions {
                document_id: None,
                cursor: cursor.clone(),
                limit: Some(RUN_LIST_RECOVERY_PAGE_SIZE),
            },
        )
        .await?;
        for (run_id, mut run) in page.runs {
            let is_active = active_runs().lock().expect("runs poisoned").contains_key(&run_id);
            if is_active || !run.status.is_active() {
                continue;
            }
            run.status = RunStatus::Failed;
            run.error = Some(RUN_STORE_RECOVERY_ERROR.to_owned());
            run.completed_at = Some(recovered_at);
            persist_run_to_document(s, &run_id, &run).await;
        }
        cursor = page.next_cursor;
        if cursor.is_none() {
            break;
        }
    }
    Ok(())
}

/// Repair interrupted script runs for a space once, before serving reads.
/// A failed pass is retried on the next call.
pub async fn ensure_space_recovered(s: &SpaceStore) {
    if recovered_spaces().lock().expect("recovered poisoned").contains(&s.space_id) {
        return;
    }
    if recover_space(s).await.is_ok() {
        recovered_spaces().lock().expect("recovered poisoned").insert(s.space_id.clone());
    }
}

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

/// Create a run document under `document_id` and track it as active. Returns the run id.
pub async fn create_run(
    s: &SpaceStore,
    series: &dyn RunLogSeries,
    config: &RunStoreConfig,
    document_id: &str,
    created_by: &str,
    initiated_by_user_id: Option<&str>,
    source_extension_id: Option<&str>,
    runtime_inputs: &Map<String, Value>,
) -> Result<String> {
    let run_id = create_id(IdType::Document);
    let now = time::now_ms();
    let run = RunState {
        status: RunStatus::Pending,
        space_id: s.space_id.clone(),
        document_id: document_id.to_owned(),
        initiated_by_user_id: initiated_by_user_id.map(str::to_owned),
        source_extension_id: source_extension_id.map(str::to_owned),
        runtime_inputs: summarize_record(runtime_inputs),
        result_artifact_path: None,
        error: None,
        started_at: None,
        completed_at: None,
        created_at: now,
        abort: None,
    };

    let retention_days = config.log_retention_days;
    s.tx(|tx| {
        let run_id = run_id.clone();
        let run = run.clone();
        async move {
            assert_document_can_parent(&tx, document_id, Some(WORKFLOW_RUN_DOCUMENT_TYPE)).await?;
            let slug = format!("workflow-run-{}", run_id.strip_prefix("doc_").unwrap_or(&run_id));
            let secs = now / 1000;
            // `changeSeq` is set by `write_run_to_document` below, in this transaction.
            tx.db
                .execute(
                    "INSERT INTO document (id, slug, type, archived, readonly, content, current_rev, published_rev, parent_id, created_at, updated_at, created_by) \
                     VALUES (?, ?, ?, 1, 1, '', 0, NULL, ?, ?, ?, ?)",
                    params![run_id.clone(), slug, WORKFLOW_RUN_DOCUMENT_TYPE, document_id, secs, secs, created_by],
                )
                .await?;
            write_run_to_document(&tx, &run_id, &run).await?;
            series
                .declare_log_series(
                    &tx,
                    &workflow_run_series_name(&run_id),
                    &run_id,
                    retention_days,
                    created_by,
                )
                .await?;
            Ok(())
        }
    })
    .await?;

    active_runs().lock().expect("runs poisoned").insert(run_id.clone(), run);
    Ok(run_id)
}

/// Apply `change` to an active run and persist the result; `None` if it is not active.
async fn update_active<F: FnOnce(&mut RunState)>(
    s: &SpaceStore,
    run_id: &str,
    change: F,
) -> Option<RunState> {
    let snapshot = {
        let mut active = active_runs().lock().expect("runs poisoned");
        let run = active.get_mut(run_id)?;
        change(run);
        run.clone()
    };
    persist_run_to_document(s, run_id, &snapshot).await;
    Some(snapshot)
}

pub async fn set_run_status(s: &SpaceStore, run_id: &str, status: RunStatus) {
    // "cancelled" is the truth about why a run ended, and the executor reports the
    // cancellation to itself as an error, so never let that overwrite it.
    let blocked = {
        let active = active_runs().lock().expect("runs poisoned");
        match active.get(run_id) {
            None => return,
            Some(run) => run.status == RunStatus::Cancelled && status == RunStatus::Failed,
        }
    };
    if blocked {
        return;
    }
    update_active(s, run_id, |run| {
        run.status = status;
        if status == RunStatus::Running && run.started_at.is_none() {
            run.started_at = Some(time::now_ms());
        }
    })
    .await;
}

pub fn set_run_abort(run_id: &str, abort: RunAbort) {
    if let Some(run) = active_runs().lock().expect("runs poisoned").get_mut(run_id) {
        run.abort = Some(abort);
    }
}

pub async fn set_run_error(s: &SpaceStore, run_id: &str, error: &str) {
    let error = summarize_string(error);
    update_active(s, run_id, |run| run.error = Some(error)).await;
}

/// Buffer a log line; the buffer is flushed by count here, and by the executor's
/// timer / [`drain_run_logs`] otherwise.
pub async fn append_run_log(
    s: &SpaceStore,
    series: &dyn RunLogSeries,
    config: &RunStoreConfig,
    run_id: &str,
    message: &str,
    level: RunLogLevel,
) {
    if !active_runs().lock().expect("runs poisoned").contains_key(run_id) {
        return;
    }
    let count = {
        let mut pending = pending_logs().lock().expect("logs poisoned");
        let lines = pending.entry(run_id.to_owned()).or_default();
        lines.push(RunLogPoint {
            ts: time::now_ms(),
            kind: "workflow.log",
            fields: RunLogFields {
                level: match level {
                    RunLogLevel::Info => "info".to_owned(),
                    RunLogLevel::Error => "error".to_owned(),
                },
                message: summarize_string(message),
                run_id: run_id.to_owned(),
            },
        });
        lines.len()
    };
    if count >= config.log_flush_lines {
        flush_run_logs(s, series, config, run_id).await;
    }
}

/// Write whatever lines are pending to the run's series. Failures are swallowed.
pub async fn flush_run_logs(
    s: &SpaceStore,
    series: &dyn RunLogSeries,
    config: &RunStoreConfig,
    run_id: &str,
) {
    let lines = pending_logs().lock().expect("logs poisoned").remove(run_id);
    let Some(lines) = lines else { return };
    let name = workflow_run_series_name(run_id);
    let batch = config.log_flush_lines.max(1);
    for chunk in lines.chunks(batch) {
        if series.ingest_points(s, &name, chunk).await.is_err() {
            return;
        }
    }
}

pub async fn write_run_result(
    s: &SpaceStore,
    run_id: &str,
    output: &Map<String, Value>,
) -> Result<()> {
    if !active_runs().lock().expect("runs poisoned").contains_key(run_id) {
        return Ok(());
    }
    let artifact =
        write_workflow_artifact(s, run_id, WorkflowArtifactKind::Result, &Value::Object(output.clone()))
            .await?;
    update_active(s, run_id, |run| run.result_artifact_path = Some(artifact.key)).await;
    Ok(())
}

/// Wait until every buffered log line is in the run's series.
pub async fn drain_run_logs(
    s: &SpaceStore,
    series: &dyn RunLogSeries,
    config: &RunStoreConfig,
    run_id: &str,
) {
    if !active_runs().lock().expect("runs poisoned").contains_key(run_id) {
        return;
    }
    flush_run_logs(s, series, config, run_id).await;
}

pub async fn finalize_run(
    s: &SpaceStore,
    series: &dyn RunLogSeries,
    config: &RunStoreConfig,
    run_id: &str,
) {
    if !active_runs().lock().expect("runs poisoned").contains_key(run_id) {
        return;
    }
    // Before the terminal status shows, so a reader that sees it sees every line.
    drain_run_logs(s, series, config, run_id).await;
    update_active(s, run_id, |run| {
        if run.status.is_active() {
            run.status = RunStatus::Completed;
        }
        if run.completed_at.is_none() {
            run.completed_at = Some(time::now_ms());
        }
    })
    .await;
    flush_run_logs(s, series, config, run_id).await;
    active_runs().lock().expect("runs poisoned").remove(run_id);
}

pub async fn cancel_run(
    s: &SpaceStore,
    series: &dyn RunLogSeries,
    config: &RunStoreConfig,
    run_id: &str,
) {
    let eligible = {
        let active = active_runs().lock().expect("runs poisoned");
        matches!(active.get(run_id), Some(run) if run.status.is_active())
    };
    if !eligible {
        return;
    }
    let snapshot = update_active(s, run_id, |run| {
        run.status = RunStatus::Cancelled;
        run.completed_at = Some(time::now_ms());
    })
    .await;

    // With an executor attached, cancelling is a request, not a teardown: the
    // script still has to unwind and the executor finishes and finalizes.
    if let Some(abort) = snapshot.and_then(|run| run.abort) {
        (abort.0)();
        return;
    }

    // Nothing is executing this run (it never started), so nobody else will finish it.
    flush_run_logs(s, series, config, run_id).await;
    active_runs().lock().expect("runs poisoned").remove(run_id);
}

/// Drop in-memory state, simulating a fresh process (documents are untouched).
pub fn reset_run_store_memory_for_tests() {
    active_runs().lock().expect("runs poisoned").clear();
    pending_logs().lock().expect("logs poisoned").clear();
    recovered_spaces().lock().expect("recovered poisoned").clear();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redacts_and_truncates() {
        let input = json!({
            "apiKey": "abc",
            "Authorization": "x",
            "name": "ok",
            "long": "x".repeat(2005),
            "nested": { "deep": { "a": 1 } },
        });
        let out = summarize_value(&input, 0);
        assert_eq!(out["apiKey"], json!("[redacted]"));
        assert_eq!(out["Authorization"], json!("[redacted]"));
        assert_eq!(out["name"], json!("ok"));
        let long = out["long"].as_str().unwrap();
        assert!(long.ends_with("…(truncated 5 chars)"));
        assert_eq!(long.chars().filter(|c| *c == 'x').count(), 2000);
        // depth 2 collapses to a descriptor.
        assert_eq!(out["nested"]["deep"], json!({ "kind": "object", "keys": ["a"], "truncatedKeys": 0 }));
    }

    #[test]
    fn caps_arrays_and_objects() {
        let items: Vec<Value> = (0..25).map(|n| json!(n)).collect();
        let out = summarize_value(&Value::Array(items), 0);
        assert_eq!(out["length"], json!(25));
        assert_eq!(out["truncatedItems"], json!(5));
        assert_eq!(out["items"].as_array().unwrap().len(), 20);
        assert_eq!(summarize_value(&json!([[[1]]]), 0), json!([[{ "kind": "array", "length": 1 }]]));

        let mut map = Map::new();
        for n in 0..22 {
            map.insert(format!("k{n}"), json!(n));
        }
        let out = summarize_value(&Value::Object(map), 0);
        assert_eq!(out["__truncatedKeys"], json!(2));
        assert_eq!(out.as_object().unwrap().len(), 21);
    }

    #[test]
    fn deserializes_run_documents() {
        let mut properties = HashMap::new();
        properties.insert(PROP_STATUS.to_owned(), "running".to_owned());
        properties.insert(PROP_STARTED_AT.to_owned(), "2024-01-02T03:04:05.006Z".to_owned());
        properties.insert(PROP_COMPLETED_AT.to_owned(), String::new());
        properties.insert(PROP_RUNTIME_INPUTS.to_owned(), r#"{"token":"t","a":1}"#.to_owned());
        let doc = RunDocument {
            doc_type: Some(WORKFLOW_RUN_DOCUMENT_TYPE.to_owned()),
            parent_id: Some("doc_parent".to_owned()),
            created_at: 100,
            properties,
        };
        let run = deserialize_run(&doc).unwrap();
        assert_eq!(run.status, RunStatus::Running);
        assert_eq!(run.document_id, "doc_parent");
        assert_eq!(run.started_at, Some(1_704_164_645_006));
        assert_eq!(run.completed_at, None);
        assert_eq!(run.created_at, 100_000);
        assert_eq!(run.runtime_inputs["token"], json!("[redacted]"));

        let wrong_type = RunDocument { doc_type: Some("workflow".to_owned()), ..doc };
        assert!(deserialize_run(&wrong_type).is_none());
    }

    #[test]
    fn run_properties_round_trip_dates() {
        let run = RunState {
            status: RunStatus::Failed,
            space_id: "s".to_owned(),
            document_id: "d".to_owned(),
            initiated_by_user_id: None,
            source_extension_id: Some("ext".to_owned()),
            runtime_inputs: Map::new(),
            result_artifact_path: None,
            error: Some("boom".to_owned()),
            started_at: Some(0),
            completed_at: None,
            created_at: 0,
            abort: None,
        };
        let props = run_properties(&run);
        assert_eq!(props.len(), 8);
        assert_eq!(props[0], (PROP_STATUS, "failed".to_owned(), "workflow-run-status"));
        assert_eq!(props[6].1, "1970-01-01T00:00:00.000Z");
        assert_eq!(props[7].1, "");
    }
}
