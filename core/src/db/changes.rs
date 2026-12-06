//! What a write changed. Port of the `SpaceChange` type in
//! `server/src/realtime/changes.ts`. The crate only *describes* changes; mapping
//! them to topics/events is the consumer's `ChangeSink`.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum SpaceChange {
    Category {
        action: CategoryAction,
        data: Map<String, Value>,
    },
    #[serde(rename_all = "camelCase")]
    DocumentProperties {
        document_id: String,
        affects_tree: bool,
        data: Map<String, Value>,
    },
    Extensions,
    #[serde(rename_all = "camelCase")]
    Audit { event: String, document_id: String },
    /// The space has due work (schedules, outbox, series maintenance): the TS
    /// `wakeSpaceAfterCommit`, which asks the space host to run it now.
    Wake,
    /// A document's search index entry is stale: the TS
    /// `scheduleDocumentSearchRefresh`. The consumer re-indexes it with its
    /// embedder (`crate::search::indexing`).
    #[serde(rename_all = "camelCase")]
    SearchRefresh { document_id: String },
    /// Points landed in a series (`ingestPoints`): the `series` sync event and,
    /// in `points`, what the TS publishes on the in-process event bus
    /// (`{ ts, series, type, documentId, fields }` each).
    #[serde(rename_all = "camelCase")]
    Series {
        name: String,
        document_id: Option<String>,
        latest_ts: i64,
        count: usize,
        points: Vec<Value>,
    },
    /// Something outside this process committed to the space's database (a
    /// CLI or migration run, a restored backup, a manual edit), detected or
    /// reported through `invalidate`. The core dropped its caches; the consumer
    /// tells its realtime clients to refetch the space and brings the search
    /// index up to date (`crate::search::indexing::refresh_stale_document_indexes`).
    /// No TS counterpart.
    Reloaded,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CategoryAction {
    Created,
    Updated,
    Deleted,
    Reordered,
}
