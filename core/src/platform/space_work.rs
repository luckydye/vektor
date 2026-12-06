//! Everything a space does in the background, run as one pass whenever its host
//! wakes it (`SpaceChange::Wake`, or the time the last pass reported). Nothing
//! polls: each kind of work reports when it is next due.
//! Port of `server/src/platform/spaceWork.ts`.
//!
//! The crate supplies [`SeriesMaintenanceWork`]. Workflow schedules and email
//! delivery need the consumer's executor and mailer, so it passes its own
//! [`SpaceWork`] for those (over `jobs::workflow_schedules::claim_due_*` and
//! `space::email_outbox`), in the TS order: schedules, series, email.
//! Times are Unix milliseconds.

use async_trait::async_trait;

use crate::db::SpaceStore;
use crate::series::maintenance::{maintain_space_series, next_series_maintenance_at};
use crate::Result;

use super::state::Platform;

/// One kind of background work in a space.
#[async_trait]
pub trait SpaceWork: Send + Sync {
    fn name(&self) -> &str;
    /// Do whatever is due at `now`.
    async fn run(&self, store: &SpaceStore, now: i64) -> Result<()>;
    /// When this work is next due, or `None` while there is none.
    async fn next_at(&self, store: &SpaceStore, now: i64) -> Result<Option<i64>>;
}

/// `seriesMaintenanceWork`: compaction, collection and retention of series.
#[derive(Debug, Clone, Copy, Default)]
pub struct SeriesMaintenanceWork;

#[async_trait]
impl SpaceWork for SeriesMaintenanceWork {
    fn name(&self) -> &str {
        "series maintenance"
    }

    async fn run(&self, store: &SpaceStore, now: i64) -> Result<()> {
        maintain_space_series(store, now).await
    }

    async fn next_at(&self, store: &SpaceStore, now: i64) -> Result<Option<i64>> {
        next_series_maintenance_at(store, now).await
    }
}

/// Run the space's due `work`; returns when the pass is next due, or `None`
/// when nothing is pending. One failing kind of work does not starve the others.
pub async fn run_space_work(
    platform: &Platform,
    space_id: &str,
    work: &[&dyn SpaceWork],
    now: i64,
) -> Result<Option<i64>> {
    let store = platform.open_space_store(space_id).await?;
    for entry in work {
        if let Err(error) = entry.run(&store, now).await {
            eprintln!("error: background work failed (space {space_id}, work {}): {error}", entry.name());
        }
    }

    let mut next: Option<i64> = None;
    for entry in work {
        if let Some(at) = entry.next_at(&store, now).await? {
            if next.map_or(true, |current| at < current) {
                next = Some(at);
            }
        }
    }
    Ok(next)
}
