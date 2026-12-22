use serde_json::{json, Map, Value};

use vektor_core::jobs::run_store::{ListRunsOptions, RunLogLevel, RunStatus};
use vektor_core::space::SpaceHandle;
use vektor_core::Result;

use super::{to_value, Args};

pub async fn dispatch(space: &SpaceHandle, method: &str, args: &Args) -> Result<Option<Value>> {
    let runs = || space.runs();
    let value = match method {
        "runs.list" => {
            let page = runs()
                .list(&ListRunsOptions {
                    source_extension_id: args.opt_string("sourceExtensionId"),
                    document_id: args.opt_string("documentId"),
                    cursor: args.opt_string("cursor"),
                    limit: args.opt_i64("limit"),
                })
                .await?;
            json!({
                "runs": page.runs.iter().map(|(id, run)| json!({ "id": id, "run": run })).collect::<Vec<_>>(),
                "nextCursor": page.next_cursor,
            })
        }
        "runs.get" => match runs().get(args.str("runId")?).await? {
            Some(run) => to_value(run)?,
            None => Value::Null,
        },
        "runs.create" => {
            let inputs = match args.get("runtimeInputs") {
                Some(Value::Object(map)) => map.clone(),
                _ => Map::new(),
            };
            json!(
                runs()
                    .create(
                        args.str("documentId")?,
                        args.str("owner")?,
                        args.opt_str("sourceExtensionId"),
                        &inputs,
                    )
                    .await?
            )
        }
        "runs.cancel" => {
            runs().cancel(args.str("runId")?).await?;
            Value::Null
        }
        "runs.status" => {
            let status = RunStatus::parse(args.str("status")?)
                .ok_or_else(|| vektor_core::Error::invalid("unknown run status"))?;
            space.runs().set_status(args.str("runId")?, status).await?;
            Value::Null
        }
        "runs.error" => {
            space.runs().set_error(args.str("runId")?, args.str("error")?).await?;
            Value::Null
        }
        "runs.log" => {
            let level = match args.opt_str("level") {
                Some("error") => RunLogLevel::Error,
                _ => RunLogLevel::Info,
            };
            space.runs().log(args.str("runId")?,
                args.str("message")?,
                level,
            )
            .await?;
            Value::Null
        }
        "runs.drainLogs" => {
            space.runs().drain_logs(args.str("runId")?).await?;
            Value::Null
        }
        "runs.finalize" => {
            space.runs().finalize(args.str("runId")?).await?;
            Value::Null
        }
        "runs.ensureRecovered" => {
            space.runs().ensure_recovered().await?;
            Value::Null
        }
        "runs.latestForDoc" => to_value(
            space.runs().latest_for_document(args.str("documentId")?).await?,
        )?,
        "runs.writeResult" => {
            let output = match args.get("output") {
                Some(Value::Object(map)) => map.clone(),
                _ => Map::new(),
            };
            space.runs().write_result(args.str("runId")?, &output).await?;
            Value::Null
        }
        "runs.writeResumeState" => {
            let Some(Value::Object(state)) = args.get("state") else {
                return Err(vektor_core::Error::invalid("state must be an object"));
            };
            space.runs().write_resume_state(args.str("runId")?, state).await?;
            Value::Null
        }
        "runs.readResumeState" => {
            to_value(space.runs().read_resume_state(args.str("runId")?).await?)?
        }
        _ => return Ok(None),
    };
    Ok(Some(value))
}
