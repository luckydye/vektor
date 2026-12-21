use serde_json::json;
use vektor_core::documents::property_store::ListPropertyValuesOptions;
use vektor_core::documents::store::CreateDocumentOptions;
use vektor_core::Error;

use crate::{object, TestSpace, DAY, HOUR, MINUTE, START};

fn child(parent_id: &str, document_type: &str, properties: serde_json::Value) -> CreateDocumentOptions {
    CreateDocumentOptions {
        parent_id: Some(parent_id.to_owned()),
        document_type: Some(document_type.to_owned()),
        properties: Some(object(properties)),
        ..Default::default()
    }
}

#[tokio::test]
async fn patches_set_replace_and_delete_properties() {
    let space = TestSpace::new().await;
    let id = space.document("untitled-document").await;
    let patch = object(json!({
        "title": "Release plan",
        "Status": { "value": "open", "type": "select" },
        "tags": ["a", "b"],
    }));
    let patched = space.properties().patch(&id, &patch, None).await.unwrap();
    assert_eq!(patched.slug.as_deref(), Some("release-plan"));

    let document = space.documents().get(&id).await.unwrap().unwrap();
    assert_eq!(document.slug, "release-plan");
    assert_eq!(document.properties["tags"], json!(["a", "b"]));
    assert_eq!(document.property_types.unwrap()["Status"], "select");

    let patch = object(json!({ "status": "done", "tags": null, "title": "Renamed" }));
    assert_eq!(space.properties().patch(&id, &patch, None).await.unwrap().slug, None);
    let document = space.documents().get(&id).await.unwrap().unwrap();
    assert_eq!(document.properties, object(json!({ "title": "Renamed", "status": "done" })));
    assert_eq!(document.property_types.unwrap()["status"], "select");
}

#[tokio::test]
async fn refused_patches_change_nothing() {
    let space = TestSpace::new().await;
    let created = space.documents().create("note", "", Default::default()).await.unwrap().meta;
    let current = space.properties().patch(&created.id, &object(json!({ "a": "1" })), None).await.unwrap();

    let stale = space
        .properties()
        .patch(&created.id, &object(json!({ "a": "2" })), Some(&[created.change_seq]))
        .await
        .unwrap();
    assert!(stale.conflict);
    for invalid in [
        json!({ "a": "2", "constructor": "x" }),
        json!({ "a": "2", "due": { "value": "someday", "type": "date" } }),
        json!({ "a": "2", " ": "x" }),
    ] {
        let patch = object(invalid);
        assert!(matches!(space.properties().patch(&created.id, &patch, None).await, Err(Error::Invalid(_))));
    }
    let document = space.documents().get(&created.id).await.unwrap().unwrap();
    assert_eq!(document.properties, object(json!({ "a": "1" })));
    assert_eq!(Some(document.change_seq), current.change_seq);
}

#[tokio::test]
async fn keys_and_values_in_use_can_be_listed() {
    let space = TestSpace::new().await;
    let parent = space.document("projects").await;
    for (status, team) in [("open", "red"), ("open", "blue"), ("on hold", "red")] {
        let options = child(&parent, "document", json!({ "status": status, "teams": [team, "all"] }));
        space.document_with("project", options).await;
    }
    let retired = child(&parent, "document", json!({ "legacy": "x" }));
    let retired = space.document_with("retired", retired).await;
    space.documents().archive(&retired, None).await.unwrap();

    let names = |properties: Vec<vektor_core::documents::properties::SpaceProperty>| {
        properties.into_iter().map(|property| property.name).collect::<Vec<_>>()
    };
    assert_eq!(names(space.properties().list(Some(&parent)).await.unwrap()), ["status", "teams"]);
    let everywhere = names(space.properties().list(None).await.unwrap());
    assert!(everywhere.contains(&"status".to_owned()) && !everywhere.contains(&"legacy".to_owned()));

    let options = |prefix: &str, limit, min_documents| ListPropertyValuesOptions {
        prefix: prefix.to_owned(),
        limit,
        min_documents,
    };
    let values = |key: &'static str, options| {
        let space = &space;
        async move { space.properties().values(key, &options).await.unwrap() }
    };
    assert_eq!(values("Status", options("O", 10, 1)).await, (vec!["open".into(), "on hold".into()], false));
    assert_eq!(values("status", options("", 1, 1)).await, (vec!["open".into()], true));
    assert_eq!(values("teams", options("", 10, 2)).await, (vec!["all".into(), "red".into()], false));
    assert_eq!(values("unknown", options("", 10, 1)).await, (vec![], false));
}

#[tokio::test]
async fn a_unique_value_goes_to_the_first_document() {
    let space = TestSpace::new().await;
    let (first, second) = (space.document("a").await, space.document("b").await);
    assert!(space.properties().insert_unique(&first, "externalId", "42").await.unwrap());
    assert!(!space.properties().insert_unique(&second, "externalId", "42").await.unwrap());
    assert!(space.properties().insert_unique(&second, "externalId", "43").await.unwrap());
}

#[tokio::test]
async fn renaming_a_column_moves_the_schema_and_every_record() {
    let space = TestSpace::new().await;
    let schema = json!({ "columns": [{ "name": "Status" }, { "name": "Owner" }] }).to_string();
    let database = space.document_with("tasks", CreateDocumentOptions {
        document_type: Some("database".into()),
        properties: Some(object(json!({ "_schema": schema }))),
        ..Default::default()
    })
    .await;
    let record = child(&database, "record", json!({ "Status": { "value": "open", "type": "select" } }));
    let record = space.document_with("task", record).await;

    assert!(matches!(
        space.properties().rename_column(&database, "Status", "owner").await,
        Err(Error::Conflict(_))
    ));
    let renamed = space.properties().rename_column(&database, "status", "State").await.unwrap();
    assert_eq!(renamed.touched_ids, [database.clone(), record.clone()]);
    let schema: serde_json::Value = serde_json::from_str(&renamed.schema_json.unwrap()).unwrap();
    assert_eq!(schema["columns"][0]["name"], "State");
    let document = space.documents().get(&record).await.unwrap().unwrap();
    assert_eq!(document.properties, object(json!({ "State": "open" })));
    assert_eq!(document.property_types.unwrap()["State"], "select");
}

#[tokio::test]
async fn a_trigger_follows_the_date_it_refers_to() {
    let space = TestSpace::new().await;
    let workflow = space.document_with("remind", CreateDocumentOptions {
        document_type: Some("workflow".into()),
        ..Default::default()
    })
    .await;
    let id = space.document("contract").await;
    let patch = object(json!({
        "Due": { "value": "2026-01-06T12:00:00Z", "type": "date" },
        "Reminder": {
            "value": { "workflow": workflow, "from": "Due", "offsetMinutes": -60 },
            "type": "trigger",
        },
    }));
    space.properties().patch(&id, &patch, None).await.unwrap();
    assert_eq!(space.properties().trigger_keys(&id).await.unwrap(), ["Reminder"]);
    assert_eq!(space.schedules().next_at().await.unwrap(), Some(START + DAY - HOUR));

    let later = object(json!({ "due": "2026-01-07T12:00:00Z" }));
    space.properties().patch(&id, &later, None).await.unwrap();
    assert_eq!(space.schedules().next_at().await.unwrap(), Some(START + 2 * DAY - HOUR));

    space.advance(2 * DAY - HOUR + MINUTE);
    let claimed = space.schedules().claim_due().await.unwrap();
    assert_eq!(claimed[0].source_document_id.as_ref(), Some(&id));

    space.properties().patch(&id, &object(json!({ "Reminder": null })), None).await.unwrap();
    assert!(space.properties().trigger_keys(&id).await.unwrap().is_empty());
}
