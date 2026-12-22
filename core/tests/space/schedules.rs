use serde_json::json;
use vektor_core::documents::store::CreateDocumentOptions;
use vektor_core::jobs::agent_schedules::{CreateAgentSchedule, CreateEventTrigger};
use vektor_core::jobs::workflow_schedules::{CreateWorkflowSchedule, UpdateWorkflowSchedule};
use vektor_core::Error;

use crate::{object, TestSpace, DAY, HOUR, MINUTE, START};

async fn workflow(space: &TestSpace) -> String {
    let options = CreateDocumentOptions { document_type: Some("workflow".into()), ..Default::default() };
    space.document_with("workflow", options).await
}

fn every_day_at_nine(document_id: &str) -> CreateWorkflowSchedule {
    CreateWorkflowSchedule {
        document_id: document_id.to_owned(),
        cron_expression: "0 9 * * *".into(),
        timezone: None,
        inputs: None,
        enabled: None,
    }
}

fn event(topic: &str) -> CreateEventTrigger {
    CreateEventTrigger {
        session_id: "chat_1".into(),
        topic: topic.into(),
        prompt: " Look at it ".into(),
        match_: Some(json!({ "status": "failed" })),
        quiet: true,
    }
}

#[tokio::test]
async fn a_due_schedule_is_claimed_once_per_occurrence() {
    let space = TestSpace::new().await;
    let workflow = workflow(&space).await;
    let schedule = space.schedules().create(every_day_at_nine(&workflow)).await.unwrap();
    assert_eq!(schedule.next_run_at, Some(START + 21 * HOUR));
    assert_eq!(space.schedules().next_at().await.unwrap(), schedule.next_run_at);
    assert!(space.schedules().claim_due().await.unwrap().is_empty());

    space.advance(21 * HOUR);
    let claimed = space.schedules().claim_due().await.unwrap();
    assert_eq!(claimed.iter().map(|claim| &claim.id).collect::<Vec<_>>(), [&schedule.id]);
    assert_eq!(claimed[0].next_run_at, Some(START + 21 * HOUR + DAY));
    assert!(space.schedules().claim_due().await.unwrap().is_empty());
}

#[tokio::test]
async fn schedules_follow_their_time_zone_and_can_be_paused() {
    let space = TestSpace::new().await;
    let workflow = workflow(&space).await;
    let berlin =
        CreateWorkflowSchedule { timezone: Some("Europe/Berlin".into()), ..every_day_at_nine(&workflow) };
    let id = space.schedules().create(berlin).await.unwrap().id;
    let update = |update| {
        let (space, id) = (&space, &id);
        async move { space.schedules().update(id, update).await.unwrap().unwrap() }
    };
    assert_eq!(space.schedules().next_at().await.unwrap(), Some(START + 20 * HOUR));

    let paused = update(UpdateWorkflowSchedule { enabled: Some(false), ..Default::default() }).await;
    assert_eq!((paused.enabled, paused.next_run_at), (false, None));
    let resumed = update(UpdateWorkflowSchedule {
        enabled: Some(true),
        timezone: Some(None),
        inputs: Some(Some(object(json!({ "city": "Berlin" })))),
        ..Default::default()
    })
    .await;
    assert_eq!(resumed.next_run_at, Some(START + 21 * HOUR));
    assert_eq!(resumed.inputs.as_deref(), Some(r#"{"city":"Berlin"}"#));

    let invalid =
        CreateWorkflowSchedule { cron_expression: "often".into(), ..every_day_at_nine(&workflow) };
    assert!(matches!(space.schedules().create(invalid).await, Err(Error::Invalid(_))));
    assert_eq!(space.schedules().list().await.unwrap().len(), 1);
}

#[tokio::test]
async fn the_wall_clock_time_holds_across_time_zones_and_dst() {
    let space = TestSpace::new().await;
    let workflow = workflow(&space).await;
    let next = |zone: &'static str, cron: &'static str| {
        let (space, workflow) = (&space, &workflow);
        async move {
            let schedule = CreateWorkflowSchedule {
                timezone: Some(zone.into()),
                cron_expression: cron.into(),
                ..every_day_at_nine(workflow)
            };
            space.schedules().create(schedule).await.unwrap().next_run_at.unwrap()
        }
    };
    assert_eq!(next("Asia/Kolkata", "0 9 * * *").await, START + 15 * HOUR + 30 * MINUTE);
    assert_eq!(next("Pacific/Auckland", "0 9 * * *").await, START + 8 * HOUR);
    assert_eq!(next("UTC", "30 * * * * *").await, START + 30);

    space.advance(82 * DAY);
    assert_eq!(next("Europe/Berlin", "0 9 * * *").await, START + 82 * DAY + 19 * HOUR, "spring forward");
    space.advance(210 * DAY);
    assert_eq!(next("Europe/Berlin", "0 9 * * *").await, START + 292 * DAY + 20 * HOUR, "fall back");
}

#[tokio::test]
async fn schedules_go_with_their_workflow() {
    let space = TestSpace::new().await;
    let workflow = workflow(&space).await;
    let first = space.schedules().create(every_day_at_nine(&workflow)).await.unwrap().id;
    let second = space.schedules().create(every_day_at_nine(&workflow)).await.unwrap().id;
    assert!(space.schedules().delete(&first).await.unwrap());
    assert!(!space.schedules().delete(&first).await.unwrap());
    space.documents().delete(&workflow, None).await.unwrap();
    assert!(space.schedules().get(&second).await.unwrap().is_none());
}

#[tokio::test]
async fn an_agent_is_woken_once_at_a_given_time() {
    let space = TestSpace::new().await;
    let agent = |run_at| CreateAgentSchedule {
        prompt: "Check the build".into(),
        session_id: Some("chat_1".into()),
        run_at,
        cron_expression: None,
        timezone: None,
    };
    assert!(matches!(space.schedules().create_agent(agent(None)).await, Err(Error::Invalid(_))));
    let id = space.schedules().create_agent(agent(Some(START + HOUR))).await.unwrap().id;
    assert!(space.schedules().get(&id).await.unwrap().is_none(), "it belongs to no workflow");

    space.advance(2 * HOUR);
    let claimed = space.schedules().claim_due().await.unwrap();
    assert_eq!(claimed[0].prompt.as_deref(), Some("Check the build"));
    space.advance(DAY);
    assert!(space.schedules().claim_due().await.unwrap().is_empty());
}

#[tokio::test]
async fn event_triggers_are_deleted_only_by_their_creator() {
    let space = TestSpace::new().await;
    let trigger = space.schedules().create_event_trigger(event(" build:done ")).await.unwrap();
    assert_eq!((trigger.topic.as_str(), trigger.schedule.prompt.as_deref()), ("build:done", Some("Look at it")));
    for topic in ["", "two words"] {
        let refused = space.schedules().create_event_trigger(event(topic)).await;
        assert!(matches!(refused, Err(Error::Invalid(_))));
    }
    assert_eq!(space.schedules().event_triggers().await.unwrap(), [trigger.clone()]);
    assert_eq!(space.schedules().agent_triggers("user_1").await.unwrap(), [trigger.schedule.clone()]);
    assert_eq!(space.schedules().next_at().await.unwrap(), None);

    let id = &trigger.schedule.id;
    assert!(!space.as_user("user_2").schedules().delete_agent_trigger(id).await.unwrap());
    assert!(space.schedules().delete_agent_trigger(id).await.unwrap());
}
