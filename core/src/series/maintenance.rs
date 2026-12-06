//! Compaction, collection of superseded objects, and retention. Compaction is
//! single-writer per series and never deletes inline.
//! Port of `server/src/series/maintenance.ts`.
//!
//! `seriesMaintenanceWork` is `crate::platform::space_work::SeriesMaintenanceWork`.

use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::sync::{Mutex, OnceLock};

use bytes::Bytes;

use crate::blob::{list_all_files, ConditionalPut, PutCondition};
use crate::db::SpaceStore;
use crate::series::catalog::{
    advance_oldest_window, claim_compaction, dirty_segment_count, forget_dirty_windows,
    list_dirty_windows, list_series, release_compaction, settle_dirty_window, SeriesRow,
};
use crate::series::format::{compare_points, encode_object, ObjectMeta};
use crate::series::limits::{
    series_limits, with_deadline, SERIES_CLAIM_TTL_MS, SERIES_SETTLE_MS,
    SERIES_SUPERSEDED_GRACE_MS, SERIES_WRITE_DEADLINE_MS,
};
use crate::series::store::{
    chunk_key, forget_listing, is_chunk, list_window, object_name, object_stamp, read_header,
    read_object, resolve_window, window_ms, window_prefix,
};
use crate::{Error, Result};
use crate::time;

const PRUNE_INTERVAL_MS: i64 = 60 * 60 * 1000;
/// Windows one prune pass may delete per series; the rest wait for the next.
const PRUNE_WINDOWS_PER_PASS: i64 = 1000;

fn last_prune_at() -> &'static Mutex<HashMap<String, i64>> {
    static M: OnceLock<Mutex<HashMap<String, i64>>> = OnceLock::new();
    M.get_or_init(|| Mutex::new(HashMap::new()))
}

fn last_prune_for(space_id: &str) -> i64 {
    last_prune_at().lock().expect("prune map poisoned").get(space_id).copied().unwrap_or(0)
}

/// Run `work` under the series' compaction claim; `false` when someone else holds it.
async fn with_claim<F, Fut>(store: &SpaceStore, series_id: &str, work: F) -> Result<bool>
where
    F: FnOnce(i64) -> Fut,
    Fut: Future<Output = Result<()>>,
{
    let claimed_at = match claim_compaction(store, series_id).await? {
        Some(claimed_at) => claimed_at,
        None => return Ok(false),
    };
    let outcome = work(claimed_at).await;
    let released = release_compaction(store, series_id, claimed_at).await;
    outcome?;
    released?;
    Ok(true)
}

/// Fold the window's live objects into one new chunk. The watermark only moves
/// forward, so a segment that lands behind an earlier chunk still gets a new key.
pub async fn compact_window(store: &SpaceStore, row: &SeriesRow, window: i64) -> Result<bool> {
    with_claim(store, &row.id, |claimed_at| async move {
        let absorbed = dirty_segment_count(store, &row.id, window).await?;
        let listed = list_window(store, &row.id, window, true).await?;
        let resolved = resolve_window(store, listed.clone()).await?;
        let chunk_key_in_use: Option<&String> = resolved.chunk.as_ref().map(|(key, _)| key);
        let segments: Vec<&String> =
            resolved.keys.iter().filter(|key| Some(*key) != chunk_key_in_use).collect();
        if segments.is_empty() {
            settle_dirty_window(store, &row.id, window, absorbed, None).await?;
            return Ok(());
        }

        let mut points = Vec::new();
        for key in &resolved.keys {
            let object = read_object(store, key).await?;
            points.extend(object.points.iter().cloned());
        }
        points.sort_by(compare_points);

        // Names of collected segments are dropped: a name matters only while listed.
        let listed_names: HashSet<String> = listed.iter().map(|key| object_name(key)).collect();
        let mut subsumes: Vec<String> = Vec::new();
        if let Some((_, header)) = &resolved.chunk {
            for name in header.subsumes.iter().flatten() {
                if listed_names.contains(name) {
                    subsumes.push(name.clone());
                }
            }
        }
        subsumes.extend(segments.iter().map(|key| object_name(key)));
        subsumes.sort();
        let previous = match &resolved.chunk {
            Some((key, _)) => object_stamp(&object_name(key)),
            None => -1,
        };
        let watermark = segments
            .iter()
            .map(|key| object_stamp(&object_name(key)))
            .fold(previous + 1, i64::max);

        // Past this, the claim may expire before the write's deadline does.
        if time::now_ms() - claimed_at > SERIES_CLAIM_TTL_MS - SERIES_WRITE_DEADLINE_MS {
            return Err(Error::other("Series compaction ran out of claim before writing"));
        }
        let compacted_at = time::now_ms();
        let buffer = encode_object(
            &ObjectMeta {
                series: &row.id,
                name: &row.name,
                window,
                subsumes: Some(subsumes),
                compacted_at: Some(compacted_at),
            },
            &points,
            series_limits()?.max_column_values,
        )?;
        let written = with_deadline(
            store.blobs.put_conditional(
                &store.space_id,
                &chunk_key(&row.id, window, watermark),
                Bytes::from(buffer),
                PutCondition::IfNoneMatch,
            ),
            SERIES_WRITE_DEADLINE_MS,
            "Series compaction",
        )
        .await?;
        forget_listing(&store.space_id, &row.id, window);
        if let ConditionalPut::Conflict = written {
            return Ok(());
        }
        settle_dirty_window(
            store,
            &row.id,
            window,
            absorbed,
            Some(Some(compacted_at + SERIES_SUPERSEDED_GRACE_MS)),
        )
        .await
    })
    .await
}

/// Delete what the newest chunk past its grace superseded: older chunks and the
/// segments it names. A newer chunk defers only its own share of the work.
pub async fn collect_window(store: &SpaceStore, row: &SeriesRow, window: i64) -> Result<bool> {
    with_claim(store, &row.id, |_claimed_at| async move {
        let keys = list_window(store, &row.id, window, true).await?;
        let chunks: Vec<&String> = keys.iter().filter(|key| is_chunk(key)).collect();
        let now = time::now_ms();
        let mut next_collect_at: Option<i64> = None;
        for index in (0..chunks.len()).rev() {
            let header = read_header(store, chunks[index]).await?;
            let collect_at = header.compacted_at.unwrap_or(0) + SERIES_SUPERSEDED_GRACE_MS;
            if collect_at > now {
                next_collect_at = Some(collect_at);
                continue;
            }
            let subsumed: HashSet<&String> = header.subsumes.iter().flatten().collect();
            let mut superseded: Vec<&String> = chunks[..index].to_vec();
            for key in &keys {
                if !is_chunk(key) && subsumed.contains(&object_name(key)) {
                    superseded.push(key);
                }
            }
            for key in superseded {
                store.blobs.delete(&store.space_id, key).await?;
            }
            forget_listing(&store.space_id, &row.id, window);
            break;
        }
        settle_dirty_window(store, &row.id, window, 0, Some(next_collect_at)).await
    })
    .await
}

/// Delete windows past retention, oldest first, and move where pruning starts.
pub async fn prune_series(store: &SpaceStore, row: &SeriesRow, now: i64) -> Result<()> {
    let (retention_days, oldest_window) = match (row.retention_days, row.oldest_window) {
        (Some(days), Some(oldest)) => (days, oldest),
        _ => return Ok(()),
    };
    // A retention change waits out the margin, so an append bounded by the old
    // value cannot land in a window being pruned under the new one.
    if row.updated_at > now - SERIES_SETTLE_MS {
        return Ok(());
    }
    let horizon = now - retention_days * crate::time::DAY_MS - SERIES_SETTLE_MS;
    let mut window = oldest_window;
    let mut pass = 0;
    while pass < PRUNE_WINDOWS_PER_PASS && window + window_ms(row) <= horizon {
        let prefix = window_prefix(&row.id, window);
        for file in list_all_files(store.blobs.as_ref(), &store.space_id, Some(prefix)).await? {
            store.blobs.delete(&store.space_id, &file.key).await?;
        }
        forget_listing(&store.space_id, &row.id, window);
        window += window_ms(row);
        pass += 1;
    }
    if window == oldest_window {
        return Ok(());
    }
    forget_dirty_windows(store, &row.id, window).await?;
    advance_oldest_window(store, &row.id, window).await
}

/// When the window may be compacted, in ms, or `None` while it has nothing to compact.
pub fn compactable_at(row: &SeriesRow, window: i64, segments: i64, now: i64) -> Option<i64> {
    if segments <= 0 {
        return None;
    }
    if segments >= row.compact_after_segments {
        return Some(now);
    }
    Some(window + window_ms(row) + SERIES_SETTLE_MS)
}

/// One maintenance pass over a space: compact, collect, and hourly prune.
/// `now` is the current time in ms. Failures of one window or series are logged
/// and do not stop the pass.
pub async fn maintain_space_series(store: &SpaceStore, now: i64) -> Result<()> {
    for dirty in list_dirty_windows(store).await? {
        let attempt: Result<()> = async {
            if let Some(collect_at) = dirty.collect_at {
                if collect_at <= now {
                    collect_window(store, &dirty.series, dirty.window).await?;
                }
            }
            if let Some(compact_at) =
                compactable_at(&dirty.series, dirty.window, dirty.segments, now)
            {
                if compact_at <= now {
                    compact_window(store, &dirty.series, dirty.window).await?;
                }
            }
            Ok(())
        }
        .await;
        if let Err(error) = attempt {
            eprintln!(
                "Series maintenance failed (space {}, series {}, window {}): {}",
                store.space_id, dirty.series.name, dirty.window, error
            );
        }
    }

    if now - last_prune_for(&store.space_id) < PRUNE_INTERVAL_MS {
        return Ok(());
    }
    last_prune_at().lock().expect("prune map poisoned").insert(store.space_id.clone(), now);
    for row in list_series(store).await? {
        if let Err(error) = prune_series(store, &row, now).await {
            eprintln!(
                "Series prune failed (space {}, series {}): {}",
                store.space_id, row.name, error
            );
        }
    }
    Ok(())
}

/// When a dirty window can next be collected or compacted, or the space's series
/// are next pruned (ms); `None` when there is nothing to do.
pub async fn next_series_maintenance_at(store: &SpaceStore, now: i64) -> Result<Option<i64>> {
    let mut times: Vec<i64> = Vec::new();
    for dirty in list_dirty_windows(store).await? {
        if let Some(collect_at) = dirty.collect_at {
            times.push(collect_at);
        }
        if let Some(compact_at) = compactable_at(&dirty.series, dirty.window, dirty.segments, now) {
            times.push(compact_at);
        }
    }
    if !list_series(store).await?.is_empty() {
        times.push(last_prune_for(&store.space_id) + PRUNE_INTERVAL_MS);
    }
    Ok(times.into_iter().min())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(compact_after: i64) -> SeriesRow {
        SeriesRow {
            id: "i".into(),
            name: "n".into(),
            kind: "log".into(),
            document_id: None,
            window_seconds: 3600,
            retention_days: None,
            compact_after_segments: compact_after,
            compacting_at: None,
            oldest_window: None,
            point_count: 0,
            byte_count: 0,
            created_at: 0,
            updated_at: 0,
            created_by: "u".into(),
        }
    }

    #[test]
    fn compaction_schedule() {
        let r = row(20);
        assert_eq!(compactable_at(&r, 0, 0, 5), None);
        assert_eq!(compactable_at(&r, 0, 20, 5), Some(5));
        assert_eq!(compactable_at(&r, 7_200_000, 3, 5), Some(7_200_000 + 3_600_000 + SERIES_SETTLE_MS));
    }
}
