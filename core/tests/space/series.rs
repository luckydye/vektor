use serde_json::{json, Value};
use vektor_core::series::catalog::{series_prefix, SeriesDeclaration, SeriesPatch};
use vektor_core::series::predicates::{CompareOp, Scalar, SeriesPredicate};
use vektor_core::series::query::{AggregateFn, SeriesAggregate, SeriesQuery};
use vektor_core::series::store::ReadOptions;
use vektor_core::Error;

use crate::{TestSpace, DAY, HOUR, MINUTE, START};

const START_MS: i64 = START * 1000;

fn metric(name: &str) -> SeriesDeclaration {
    SeriesDeclaration {
        name: name.into(),
        kind: "metric".into(),
        document_id: None,
        window_seconds: Some(HOUR),
        retention_days: Some(7),
        compact_after_segments: None,
    }
}

fn point(second: i64, host: &str, value: i64) -> Value {
    json!({ "ts": START_MS + second * 1000, "type": "load", "fields": { "host": host, "v": value } })
}

fn first_hour() -> ReadOptions {
    ReadOptions { from: START_MS, to: START_MS + HOUR * 1000, ..Default::default() }
}

/// Two batches in one window, written out of order.
async fn measured(space: &TestSpace) {
    space.series().declare(&metric("load")).await.unwrap();
    space.series().ingest("load", &[point(30, "a", 3), point(10, "b", 10)]).await.unwrap();
    let last = space.series().ingest("load", &[point(20, "a", 1), point(40, "b", 20)]).await.unwrap();
    assert_eq!((last.count, last.latest_ts), (2, START_MS + 40_000));
}

async fn values(space: &TestSpace, options: &ReadOptions) -> Vec<Value> {
    let read = space.series().read("load", options).await.unwrap();
    read.points.into_iter().map(|point| point.fields["v"].clone()).collect()
}

#[tokio::test]
async fn a_series_is_declared_once() {
    let space = TestSpace::new().await;
    assert!(space.series().declare(&metric("load")).await.unwrap().created);
    assert!(!space.series().declare(&metric("load")).await.unwrap().created);
    let other = SeriesDeclaration { kind: "log".into(), ..metric("load") };
    assert!(matches!(space.series().declare(&other).await, Err(Error::Conflict(_))));
    let unknown = SeriesDeclaration { kind: "video".into(), ..metric("clip") };
    for invalid in [metric("bad name"), unknown] {
        assert!(matches!(space.series().declare(&invalid).await, Err(Error::Invalid(_))));
    }
    assert_eq!(space.series().list().await.unwrap().len(), 1);
    assert!(space.series().get("missing").await.unwrap().is_none());
    assert!(matches!(space.series().require("missing").await, Err(Error::NotFound(_))));

    let patch = SeriesPatch { retention_days: Some(None), ..Default::default() };
    let patched = space.series().patch("load", &patch).await.unwrap().unwrap();
    assert_eq!(patched.retention_days, None);
}

#[tokio::test]
async fn points_read_back_in_time_order_a_page_at_a_time() {
    let space = TestSpace::new().await;
    measured(&space).await;
    assert_eq!(values(&space, &first_hour()).await, [10, 1, 3, 20]);
    let newest_first = ReadOptions { descending: true, ..first_hour() };
    assert_eq!(values(&space, &newest_first).await, [20, 3, 1, 10]);

    let page = ReadOptions { limit: Some(3), ..first_hour() };
    let cursor = space.series().read("load", &page).await.unwrap().next_cursor;
    assert!(cursor.is_some());
    assert_eq!(values(&space, &ReadOptions { cursor, ..page }).await, [20]);
}

#[tokio::test]
async fn queries_aggregate_per_group_and_bucket() {
    let space = TestSpace::new().await;
    measured(&space).await;
    let query = SeriesQuery {
        from: START_MS,
        to: START_MS + 60_000,
        where_: vec![],
        every: None,
        group_by: Some("host".into()),
        select: vec![
            SeriesAggregate { function: AggregateFn::Count, column: String::new() },
            SeriesAggregate { function: AggregateFn::Avg, column: "v".into() },
        ],
    };
    let rows = |query: SeriesQuery| {
        let space = &space;
        async move {
            let result = space.series().query("load", &query, true).await.unwrap();
            let numbers = |values: Vec<Value>| values.iter().map(|v| v.as_f64().unwrap()).collect::<Vec<_>>();
            result
                .rows
                .into_iter()
                .map(|row| (row.bucket - START_MS, row.group.unwrap_or_default(), numbers(row.values)))
                .collect::<Vec<_>>()
        }
    };
    assert_eq!(
        rows(query.clone()).await,
        [(0, json!("a"), vec![2.0, 2.0]), (0, json!("b"), vec![2.0, 15.0])]
    );
    let only_a = SeriesPredicate::Compare {
        column: "host".into(),
        op: CompareOp::Eq,
        value: Scalar::Str("a".into()),
    };
    let bucketed = SeriesQuery { every: Some(30_000), group_by: None, where_: vec![only_a], ..query };
    assert_eq!(
        rows(bucketed).await,
        [(0, Value::Null, vec![1.0, 1.0]), (30_000, Value::Null, vec![1.0, 3.0])]
    );
}

#[tokio::test]
async fn points_outside_the_accepted_time_are_refused() {
    let space = TestSpace::new().await;
    space.series().declare(&metric("load")).await.unwrap();
    for seconds in [HOUR, -8 * DAY] {
        let batch = [point(0, "a", 1), point(seconds, "a", 1)];
        assert!(matches!(space.series().ingest("load", &batch).await, Err(Error::Invalid(_))));
    }
    assert!(matches!(space.series().ingest("load", &[]).await, Err(Error::Invalid(_))));
    assert!(matches!(space.series().ingest("missing", &[point(0, "a", 1)]).await, Err(Error::NotFound(_))));
    assert!(values(&space, &first_hour()).await.is_empty());
}

#[tokio::test]
async fn maintenance_compacts_without_changing_a_reading() {
    let space = TestSpace::new().await;
    measured(&space).await;
    let prefix = series_prefix(&space.series().require("load").await.unwrap().id);
    assert_eq!(space.blob_keys(&prefix).await.len(), 2);

    space.advance(2 * HOUR);
    let due = space.series().next_maintenance_at().await.unwrap().unwrap();
    assert!(due <= (START + 2 * HOUR) * 1000);
    space.series().maintain().await.unwrap();
    assert_eq!(values(&space, &first_hour()).await, [10, 1, 3, 20]);

    space.advance(10 * MINUTE);
    space.series().maintain().await.unwrap();
    assert_eq!(space.blob_keys(&prefix).await.len(), 1, "the segments are merged into one chunk");
    assert_eq!(values(&space, &first_hour()).await, [10, 1, 3, 20]);
}

#[tokio::test]
async fn points_past_their_retention_and_deleted_series_leave_nothing() {
    let space = TestSpace::new().await;
    measured(&space).await;
    let prefix = series_prefix(&space.series().require("load").await.unwrap().id);
    space.advance(8 * DAY);
    space.series().maintain().await.unwrap();
    assert!(space.blob_keys(&prefix).await.is_empty());
    assert!(values(&space, &first_hour()).await.is_empty());

    let current = 8 * DAY;
    space.series().ingest("load", &[point(current, "a", 1)]).await.unwrap();
    assert_eq!(space.blob_keys(&prefix).await.len(), 1);
    assert!(space.series().delete("load").await.unwrap());
    assert!(!space.series().delete("load").await.unwrap());
    assert!(space.blob_keys(&prefix).await.is_empty());
}
