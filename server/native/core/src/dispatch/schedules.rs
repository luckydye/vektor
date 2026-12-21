use serde_json::Value;

use vektor_core::jobs::agent_schedules::{CreateAgentSchedule, CreateEventTrigger};
use vektor_core::jobs::workflow_schedules::{
    CreateWorkflowSchedule, UpdateWorkflowSchedule,
};
use vektor_core::space::SpaceHandle;
use vektor_core::Result;

use super::{to_value, Args};

fn map_inputs(args: &Args) -> Option<serde_json::Map<String, Value>> {
    match args.get("inputs") {
        Some(Value::Object(map)) => Some(map.clone()),
        _ => None,
    }
}

pub async fn dispatch(space: &SpaceHandle, method: &str, args: &Args) -> Result<Option<Value>> {
    let schedules = || space.schedules();
    let value = match method {
        "schedules.list" => to_value(schedules().list().await?)?,
        "schedules.get" => match schedules().get(args.str("id")?).await? {
            Some(schedule) => to_value(schedule)?,
            None => Value::Null,
        },
        "schedules.create" => {
            let params = CreateWorkflowSchedule {
                document_id: args.string("documentId")?,
                cron_expression: args.string("cronExpression")?,
                timezone: args.opt_string("timezone"),
                inputs: map_inputs(args),
                enabled: args.opt_bool("enabled"),
            };
            to_value(schedules().create(params).await?)?
        }
        "schedules.update" => {
            let update = UpdateWorkflowSchedule {
                cron_expression: args.opt_string("cronExpression"),
                timezone: args.raw("timezone").map(|_| args.opt_string("timezone")),
                inputs: args.raw("inputs").map(|_| map_inputs(args)),
                enabled: args.opt_bool("enabled"),
            };
            match schedules().update(args.str("id")?, update).await? {
                Some(schedule) => to_value(schedule)?,
                None => Value::Null,
            }
        }
        "schedules.delete" => to_value(schedules().delete(args.str("id")?).await?)?,
        "schedules.nextAt" => {
            to_value(space.schedules().next_at().await?)?
        }
        "schedules.claimDue" => {
            to_value(space.schedules().claim_due().await?)?
        }
        "schedules.createAgent" => to_value(
            space.schedules().create_agent(CreateAgentSchedule {
                    prompt: args.string("prompt")?,
                    session_id: args.opt_string("sessionId"),
                    run_at: args.opt_i64("runAt"),
                    cron_expression: args.opt_string("cronExpression"),
                    timezone: args.opt_string("timezone"),
                },
            )
            .await?,
        )?,
        "schedules.listAgent" => to_value(
            space.schedules().agent_triggers(args.str("createdBy")?).await?,
        )?,
        "schedules.listEventTriggers" => {
            to_value(space.schedules().event_triggers().await?)?
        }
        "schedules.createEventTrigger" => to_value(
            space.schedules().create_event_trigger(CreateEventTrigger {
                    session_id: args.string("sessionId")?,
                    topic: args.string("topic")?,
                    prompt: args.string("prompt")?,
                    match_: args.get("match").cloned(),
                    quiet: args.bool("quiet"),
                },
            )
            .await?,
        )?,
        "schedules.deleteAgent" => serde_json::json!(
            space.schedules().delete_agent_trigger(args.str("id")?).await?
        ),
        _ => return Ok(None),
    };
    Ok(Some(value))
}
