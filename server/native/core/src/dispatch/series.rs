use serde_json::{json, Value};

use vektor_core::series::catalog::{
    record_append, require_series, SeriesDeclaration, SeriesPatch,
};
use vektor_core::series::filter::parse_series_filter;
use vektor_core::series::maintenance::{maintain_space_series, next_series_maintenance_at};
use vektor_core::series::predicates::parse_predicates;
use vektor_core::series::store::{read_series_points, ReadOptions};
use vektor_core::space::SpaceHandle;
use vektor_core::{Error, Result};

use super::{to_value, Args};

pub async fn dispatch(space: &SpaceHandle, method: &str, args: &Args) -> Result<Option<Value>> {
    let series = || space.series();
    let value = match method {
        "series.list" => to_value(series().list().await?)?,
        "series.get" => match series().get(args.str("name")?).await? {
            Some(row) => to_value(row)?,
            None => Value::Null,
        },
        "series.declare" => to_value(
            series()
                .declare(&SeriesDeclaration {
                    name: args.string("name")?,
                    kind: args.string("kind")?,
                    document_id: args.opt_string("documentId"),
                    window_seconds: args.opt_i64("windowSeconds"),
                    retention_days: args.opt_i64("retentionDays"),
                    compact_after_segments: args.opt_i64("compactAfterSegments"),
                })
                .await?,
        )?,
        "series.patch" => {
            let patch = SeriesPatch {
                retention_days: args
                    .get("retentionDays")
                    .map(|_| args.opt_i64("retentionDays")),
                compact_after_segments: args.opt_i64("compactAfterSegments"),
            };
            match series().patch(args.str("name")?, &patch).await? {
                Some(row) => to_value(row)?,
                None => Value::Null,
            }
        }
        "series.delete" => to_value(series().delete(args.str("name")?).await?)?,
        "series.append" => {
            let points = args
                .get("points")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            let appended = series().append(args.str("name")?, &points).await?;
            json!({
                "series": to_value(appended.series)?,
                "points": to_value(appended.points)?,
                "latestTs": appended.latest_ts,
                "count": appended.count,
            })
        }
        "series.ingest" => {
            let points = args
                .get("points")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            let result = series().ingest(args.str("name")?, &points).await?;
            json!({ "latestTs": result.latest_ts, "count": result.count })
        }
        "series.readPoints" => {
            let from = args
                .opt_i64("from")
                .ok_or_else(|| Error::invalid("from and to must be integers (ms) with from < to"))?;
            let to = args
                .opt_i64("to")
                .ok_or_else(|| Error::invalid("from and to must be integers (ms) with from < to"))?;
            let mut where_ = parse_predicates(args.get("where"))?;
            if let Some(filter) = args.opt_str("filter") {
                if !filter.is_empty() {
                    where_.extend(parse_series_filter(filter)?);
                }
            }
            let descending = match args.opt_str("order") {
                None | Some("asc") => false,
                Some("desc") => true,
                Some(other) => {
                    return Err(Error::invalid(format!(
                        "order must be \"asc\" or \"desc\", got \"{other}\""
                    )))
                }
            };
            let page = read_series_points(
                space.store(),
                args.str("name")?,
                &ReadOptions {
                    from,
                    to,
                    where_,
                    limit: args.opt_usize("limit"),
                    cursor: args.opt_string("cursor"),
                    descending,
                },
            )
            .await?;
            json!({
                "points": to_value(page.points)?,
                "nextCursor": page.next_cursor,
            })
        }
        "series.require" => to_value(require_series(space.store(), args.str("name")?).await?)?,
        "series.recordAppend" => {
            record_append(
                space.store(),
                args.str("seriesId")?,
                &args.json::<Vec<i64>>("windows")?,
                args.i64("points")?,
                args.i64("bytes")?,
            )
            .await?;
            Value::Null
        }
        "series.maintain" => {
            maintain_space_series(space.store()).await?;
            Value::Null
        }
        "series.nextMaintenanceAt" => {
            to_value(next_series_maintenance_at(space.store()).await?)?
        }
        "series.query" => {
            let query = args
                .get("query")
                .cloned()
                .ok_or_else(|| Error::invalid("missing argument: query"))?;
            let parsed = vektor_core::series::query::parse_series_query(&query)?;
            let prune = args.get("prune").and_then(Value::as_bool).unwrap_or(true);
            to_value(series().query(args.str("name")?, &parsed, prune).await?)?
        }
        _ => return Ok(None),
    };
    Ok(Some(value))
}
