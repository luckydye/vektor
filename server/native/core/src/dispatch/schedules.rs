use serde_json::Value;

use vektor_core::jobs::workflow_schedules::{CreateWorkflowSchedule, UpdateWorkflowSchedule};
use vektor_core::space::SpaceHandle;
use vektor_core::Result;

use super::{to_value, Args};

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
                inputs: match args.get("inputs") {
                    Some(Value::Object(map)) => Some(map.clone()),
                    _ => None,
                },
                enabled: args.opt_bool("enabled"),
            };
            to_value(schedules().create(params).await?)?
        }
        "schedules.update" => {
            let update = UpdateWorkflowSchedule {
                cron_expression: args.opt_string("cronExpression"),
                timezone: args.get("timezone").map(|_| args.opt_string("timezone")),
                inputs: args.get("inputs").map(|_| match args.get("inputs") {
                    Some(Value::Object(map)) => Some(map.clone()),
                    _ => None,
                }),
                enabled: args.opt_bool("enabled"),
            };
            match schedules().update(args.str("id")?, update).await? {
                Some(schedule) => to_value(schedule)?,
                None => Value::Null,
            }
        }
        "schedules.delete" => to_value(schedules().delete(args.str("id")?).await?)?,
        _ => return Ok(None),
    };
    Ok(Some(value))
}
