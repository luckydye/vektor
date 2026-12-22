use serde_json::{json, Value};
use vektor_core::documents::store::CreateDocumentOptions;
use vektor_core::jobs::run_store::{
    workflow_run_series_name, ListRunsOptions, RunLogLevel, RunStatus, RUN_STORE_RECOVERY_ERROR,
};
use vektor_core::series::store::ReadOptions;
use vektor_core::Error;

use crate::{deps, object, TestSpace, MINUTE, START};

async fn workflow(space: &TestSpace) -> String {
    let options = CreateDocumentOptions { document_type: Some("workflow".into()), ..Default::default() };
    space.document_with("workflow", options).await
}

async fn run(space: &TestSpace, workflow: &str) -> String {
    space.runs().create(workflow, "user_1", None, &object(json!({}))).await.unwrap()
}

#[tokio::test]
async fn a_run_goes_from_pending_to_its_result() {
    let space = TestSpace::new().await;
    let workflow = workflow(&space).await;
    let inputs = object(json!({ "city": "Berlin", "apiKey": "hunter2" }));
    let id = space.runs().create(&workflow, "user_1", Some("weather"), &inputs).await.unwrap();
    let pending = space.runs().get(&id).await.unwrap().unwrap();
    assert_eq!((pending.status, pending.started_at), (RunStatus::Pending, None));
    assert_eq!(Value::Object(pending.runtime_inputs), json!({ "city": "Berlin", "apiKey": "[redacted]" }));

    space.advance(MINUTE);
    space.runs().set_status(&id, RunStatus::Running).await.unwrap();
    space.runs().log(&id, "fetching", RunLogLevel::Info).await.unwrap();
    space.runs().log(&id, "slow answer", RunLogLevel::Error).await.unwrap();
    space.runs().drain_logs(&id).await.unwrap();
    space.runs().write_result(&id, &object(json!({ "degrees": 21 }))).await.unwrap();
    space.advance(MINUTE);
    space.runs().finalize(&id).await.unwrap();

    let space = space.restart(deps()).await;
    let done = space.runs().get(&id).await.unwrap().unwrap();
    assert_eq!((done.status, done.document_id.as_str()), (RunStatus::Completed, workflow.as_str()));
    assert_eq!(done.started_at, Some((START + MINUTE) * 1000));
    assert_eq!(done.completed_at, Some((START + 2 * MINUTE) * 1000));
    let artifact = done.result_artifact_path.unwrap();
    let result = space.platform.blobs.read(space.id(), &artifact).await.unwrap().unwrap();
    assert_eq!(serde_json::from_slice::<Value>(&result).unwrap(), json!({ "degrees": 21 }));

    let range = ReadOptions { from: START * 1000, to: (START + 5 * MINUTE) * 1000, ..Default::default() };
    let logs = space.series().read(&workflow_run_series_name(&id), &range).await.unwrap();
    let lines: Vec<_> =
        logs.points.iter().map(|point| (&point.fields["level"], &point.fields["message"])).collect();
    assert_eq!(lines, [(&json!("info"), &json!("fetching")), (&json!("error"), &json!("slow answer"))]);
}

#[tokio::test]
async fn resume_state_survives_a_restart_and_is_encrypted_at_rest() {
    let space = TestSpace::new().await;
    let id = run(&space, &workflow(&space).await).await;
    assert_eq!(space.runs().read_resume_state(&id).await.unwrap(), None);

    let state = object(json!({ "inputs": { "apiKey": "hunter2" }, "steps": { "a": { "out": 1 } } }));
    space.runs().write_resume_state(&id, &state).await.unwrap();
    let key = format!("artifacts/workflow/{id}/resume.json");
    let stored = space.platform.blobs.read(space.id(), &key).await.unwrap().unwrap();
    assert!(!String::from_utf8_lossy(&stored).contains("hunter2"));

    let space = space.restart(deps()).await;
    assert_eq!(space.runs().read_resume_state(&id).await.unwrap(), Some(state));

    space.platform.blobs.put(space.id(), &key, "{}".into()).await.unwrap();
    assert!(space.runs().read_resume_state(&id).await.is_err());
}

#[tokio::test]
async fn a_cancelled_run_stays_cancelled() {
    let space = TestSpace::new().await;
    let id = run(&space, &workflow(&space).await).await;
    space.runs().set_status(&id, RunStatus::Running).await.unwrap();
    space.runs().cancel(&id).await.unwrap();
    space.runs().set_status(&id, RunStatus::Failed).await.unwrap();
    space.runs().set_error(&id, "too late").await.unwrap();
    space.runs().finalize(&id).await.unwrap();
    let cancelled = space.runs().get(&id).await.unwrap().unwrap();
    assert_eq!((cancelled.status, cancelled.error), (RunStatus::Cancelled, None));
    assert!(cancelled.completed_at.is_some());
}

#[tokio::test]
async fn runs_a_dead_process_left_behind_are_failed() {
    let space = TestSpace::new().await;
    let workflow = workflow(&space).await;
    let lost = run(&space, &workflow).await;
    space.runs().set_status(&lost, RunStatus::Running).await.unwrap();

    let space = space.restart(deps()).await;
    let current = run(&space, &workflow).await;
    space.runs().ensure_recovered().await.unwrap();
    let failed = space.runs().get(&lost).await.unwrap().unwrap();
    assert_eq!(failed.status, RunStatus::Failed);
    assert_eq!(failed.error.as_deref(), Some(RUN_STORE_RECOVERY_ERROR));
    assert_eq!(space.runs().get(&current).await.unwrap().unwrap().status, RunStatus::Pending);
}

#[tokio::test]
async fn runs_are_listed_newest_first_per_workflow() {
    let space = TestSpace::new().await;
    let (first, second) = (workflow(&space).await, workflow(&space).await);
    let mut ids = Vec::new();
    for _ in 0..3 {
        ids.insert(0, run(&space, &first).await);
        space.advance(MINUTE);
    }
    let other = space.runs().create(&second, "user_1", Some("ext"), &object(json!({}))).await.unwrap();

    let list = |options: ListRunsOptions| {
        let space = &space;
        async move {
            let page = space.runs().list(&options).await.unwrap();
            (page.runs.into_iter().map(|(id, _)| id).collect::<Vec<_>>(), page.next_cursor)
        }
    };
    let of_first = ListRunsOptions { document_id: Some(first.clone()), limit: Some(2), ..Default::default() };
    let (page, cursor) = list(of_first.clone()).await;
    assert_eq!(page, ids[..2]);
    let (page, cursor) = list(ListRunsOptions { cursor, ..of_first }).await;
    assert_eq!((page, cursor), (ids[2..].to_vec(), None));
    let by_extension = ListRunsOptions { source_extension_id: Some("ext".into()), ..Default::default() };
    assert_eq!(list(by_extension).await.0, [other]);
    assert_eq!(space.runs().latest_for_document(&first).await.unwrap(), Some(ids[0].clone()));
    assert_eq!(space.runs().latest_for_document("doc_missing").await.unwrap(), None);
}

#[tokio::test]
async fn a_run_needs_a_document_that_can_hold_it() {
    let space = TestSpace::new().await;
    let options = CreateDocumentOptions { document_type: Some("database".into()), ..Default::default() };
    let database = space.document_with("database", options).await;
    for parent in [database.as_str(), "doc_missing"] {
        let refused = space.runs().create(parent, "user_1", None, &object(json!({}))).await;
        assert!(matches!(refused, Err(Error::Invalid(_))));
    }
    assert!(space.runs().list(&Default::default()).await.unwrap().runs.is_empty());
}
