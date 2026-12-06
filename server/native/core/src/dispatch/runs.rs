use serde_json::{json, Map, Value};

use vektor_core::jobs::run_store::{
    append_run_log, drain_run_logs, ensure_space_recovered, finalize_run,
    flush_run_logs, get_latest_run_id_for_doc, set_run_error, set_run_status,
    write_run_result, ListRunsOptions, RunLogLevel, RunStatus,
};
use vektor_core::jobs::workflow_runs::StartWorkflowRunOptions;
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
        "runs.start" => {
            let inputs = match args.get("runtimeInputs") {
                Some(Value::Object(map)) => Some(map.clone()),
                _ => None,
            };
            let started = runs()
                .start(
                    args.str("documentId")?,
                    args.opt_string("liveContent"),
                    StartWorkflowRunOptions {
                        source_extension_id: args.opt_string("sourceExtensionId"),
                        runtime_inputs: inputs,
                        seed_cache: None,
                        runner: args.opt_string("runner"),
                    },
                )
                .await?;
            json!({
                "runId": started.run_id,
                "code": started.code,
                "sourceExtensionId": started.options.source_extension_id,
                "runtimeInputs": started.options.runtime_inputs,
                "runner": started.options.runner,
            })
        }
        "runs.cancel" => {
            runs().cancel(args.str("runId")?).await?;
            Value::Null
        }
        "runs.status" => {
            let status = RunStatus::parse(args.str("status")?)
                .ok_or_else(|| vektor_core::Error::invalid("unknown run status"))?;
            set_run_status(space.store(), args.str("runId")?, status).await?;
            Value::Null
        }
        "runs.error" => {
            set_run_error(space.store(), args.str("runId")?, args.str("error")?).await?;
            Value::Null
        }
        "runs.log" => {
            let level = match args.opt_str("level") {
                Some("error") => RunLogLevel::Error,
                _ => RunLogLevel::Info,
            };
            append_run_log(
                space.store(),
                args.str("runId")?,
                args.str("message")?,
                level,
            )
            .await?;
            Value::Null
        }
        "runs.drainLogs" => {
            drain_run_logs(space.store(), args.str("runId")?).await?;
            Value::Null
        }
        "runs.flushLogs" => {
            flush_run_logs(space.store(), args.str("runId")?).await?;
            Value::Null
        }
        "runs.finalize" => {
            finalize_run(space.store(), args.str("runId")?).await?;
            Value::Null
        }
        "runs.ensureRecovered" => {
            ensure_space_recovered(space.store()).await?;
            Value::Null
        }
        "runs.latestForDoc" => to_value(
            get_latest_run_id_for_doc(space.store(), args.str("documentId")?).await?,
        )?,
        "runs.writeResult" => {
            let output = match args.get("output") {
                Some(Value::Object(map)) => map.clone(),
                _ => Map::new(),
            };
            write_run_result(space.store(), args.str("runId")?, &output).await?;
            Value::Null
        }
        _ => return Ok(None),
    };
    Ok(Some(value))
}
