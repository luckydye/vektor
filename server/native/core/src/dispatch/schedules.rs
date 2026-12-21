use serde_json::Value;

use vektor_core::jobs::agent_schedules::{self, CreateAgentSchedule, CreateEventTrigger};
use vektor_core::jobs::workflow_schedules::{
    self, CreateWorkflowSchedule, UpdateWorkflowSchedule,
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
                timezone: if args.bool("timezoneSet") {
                    Some(args.opt_string("timezone"))
                } else {
                    None
                },
                inputs: if args.bool("inputsSet") {
                    Some(map_inputs(args))
                } else {
                    None
                },
                enabled: args.opt_bool("enabled"),
            };
            match schedules().update(args.str("id")?, update).await? {
                Some(schedule) => to_value(schedule)?,
                None => Value::Null,
            }
        }
        "schedules.delete" => to_value(schedules().delete(args.str("id")?).await?)?,
        "schedules.nextAt" => {
            to_value(workflow_schedules::next_workflow_schedule_at(space.store()).await?)?
        }
        "schedules.claimDue" => {
            to_value(workflow_schedules::claim_due_workflow_schedules(space.store()).await?)?
        }
        "schedules.createAgent" => to_value(
            agent_schedules::create_agent_schedule(
                space.store(),
                CreateAgentSchedule {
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
            agent_schedules::list_agent_triggers(space.store(), args.str("createdBy")?).await?,
        )?,
        "schedules.listEventTriggers" => {
            to_value(agent_schedules::list_event_triggers(space.store()).await?)?
        }
        "schedules.createEventTrigger" => to_value(
            agent_schedules::create_event_trigger(
                space.store(),
                CreateEventTrigger {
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
            agent_schedules::delete_agent_trigger(space.store(), args.str("id")?).await?
        ),
        _ => return Ok(None),
    };
    Ok(Some(value))
}
