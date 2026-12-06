//! Ingesting points with their announcement. Data part of
//! `server/src/events/events.ts` (`ingestPoints`): the in-process event bus and
//! the realtime sync event are the consumer's, reached through
//! [`SpaceChange::Series`].

use serde_json::{json, Value};

use crate::db::{SpaceChange, SpaceStore};
use crate::Result;

use super::store::append_points;

/// What an ingest stored: the newest event time and how many points landed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct IngestResult {
    pub latest_ts: i64,
    pub count: usize,
}

/// Append `points` to the series `name` and announce them.
pub(crate) async fn ingest_points(store: &SpaceStore, name: &str, points: &[Value]) -> Result<IngestResult> {
    let appended = append_points(store, name, points).await?;
    let series = &appended.series;
    let published: Vec<Value> = appended
        .points
        .iter()
        .map(|point| {
            json!({
                "ts": point.ts,
                "series": series.name,
                "type": point.point_type,
                "documentId": series.document_id,
                "fields": point.fields,
            })
        })
        .collect();
    store.emit([SpaceChange::Series {
        name: series.name.clone(),
        document_id: series.document_id.clone(),
        latest_ts: appended.latest_ts,
        count: appended.count,
        points: published,
    }]);
    Ok(IngestResult { latest_ts: appended.latest_ts, count: appended.count })
}
