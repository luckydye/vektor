use async_trait::async_trait;

use crate::db::SpaceStore;
use crate::series::maintenance::{maintain_space_series, next_series_maintenance_at};
use crate::Result;

#[async_trait]
pub trait SpaceWork: Send + Sync {
    fn name(&self) -> &str;
    async fn run(&self, store: &SpaceStore) -> Result<()>;
    async fn next_at(&self, store: &SpaceStore) -> Result<Option<i64>>;
}

#[derive(Debug, Clone, Copy, Default)]
pub struct SeriesMaintenanceWork;

#[async_trait]
impl SpaceWork for SeriesMaintenanceWork {
    fn name(&self) -> &str {
        "series maintenance"
    }

    async fn run(&self, store: &SpaceStore) -> Result<()> {
        maintain_space_series(store).await
    }

    async fn next_at(&self, store: &SpaceStore) -> Result<Option<i64>> {
        next_series_maintenance_at(store).await
    }
}

pub(crate) async fn run_space_work(store: &SpaceStore, work: &[&dyn SpaceWork]) -> Result<Option<i64>> {
    for entry in work {
        if let Err(error) = entry.run(store).await {
            eprintln!("error: background work failed (space {}, work {}): {error}", store.space_id, entry.name());
        }
    }

    let mut next: Option<i64> = None;
    for entry in work {
        if let Some(at) = entry.next_at(store).await? {
            if next.map_or(true, |current| at < current) {
                next = Some(at);
            }
        }
    }
    Ok(next)
}
