use serde_json::{json, Map, Value};

use vektor_core::jobs::run_store::ListRunsOptions;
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
        _ => return Ok(None),
    };
    Ok(Some(value))
}
