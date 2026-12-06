//! Canvas, large content, workflows, secrets, credentials, series, categories,
//! extensions, chat sessions and preferences of a space the TS server wrote.
//! Skipped unless `VEKTOR_TS_SPACE2_DIR` (a TS data directory; use a copy, the
//! test writes), `VEKTOR_TS_SPACE2_ID` and `VEKTOR_TS_USER_ID` are set. The
//! secrets key comes from the usual env (`VEKTOR_AUTH_SECRET` / `AUTH_SECRET`).
//! With `VEKTOR_TS_CHAT_SESSION_ID` it also reads that session and its messages.
//! What it read goes to `core-read2.json`, what it wrote to `core-wrote2.json`.

use serde_json::{json, Map, Value};
use vektor_core::acl::access_tokens::{
    create_access_token, list_access_tokens, lookup_access_token, CreateAccessTokenOptions,
};
use vektor_core::acl::permissions::ResourceType;
use vektor_core::acl::share_links::list_share_links;
use vektor_core::ai::chat_sessions::{
    append_chat_messages, create_chat_session, get_chat_session, list_channels, list_visible_chat_messages, ChatAccess,
    ChatRole, ChatSessionSource, ChatVisibility, NewChatMessage, NewChatSession,
};
use vektor_core::canvas::snapshot::{read_canvas_snapshot, store_canvas_content};
use vektor_core::db::{create_id, IdType};
use vektor_core::documents::categories::{create_category, list_categories, CategoryInput};
use vektor_core::documents::revisions::{get_revision_content, list_revision_metadata};
use vektor_core::documents::store::{
    create_document, get_document, get_document_content, list_documents, CreateDocumentOptions,
    ListDocumentsOptions,
};
use vektor_core::jobs::run_store::{
    get_run_for_read, list_runs, workflow_run_series_name, ListRunsOptions,
};
use vektor_core::jobs::workflow_schedules::{
    create_workflow_schedule, list_workflow_schedules, CreateWorkflowSchedule,
};
use vektor_core::jobs::workflow_step_cache::read_run_resume_state;
use vektor_core::platform::config::Config;
use vektor_core::platform::state::Platform;
use vektor_core::series::catalog::{declare_series, list_series, SeriesDeclaration};
use vektor_core::series::query::{query_series, AggregateFn, SeriesAggregate, SeriesQuery};
use vektor_core::series::store::{append_points, read_series_points, ReadOptions};
use vektor_core::space::extensions::{get_extension_package, list_extensions};
use vektor_core::space::space_secrets::{get_space_secret_value, list_space_secrets, upsert_space_secret};
use vektor_core::space::spaces::list_space_preferences;

fn record<T: serde::Serialize, E: std::fmt::Debug>(out: &mut Map<String, Value>, key: &str, value: Result<T, E>) {
    let value = match value {
        Ok(value) => serde_json::to_value(value).unwrap_or_else(|e| json!(format!("unserializable: {e}"))),
        Err(error) => json!({ "ERROR": format!("{error:?}") }),
    };
    out.insert(key.to_owned(), value);
}

#[tokio::test]
async fn reads_and_writes_the_rest_of_a_ts_written_space() {
    let (Ok(dir), Ok(space_id), Ok(user_id)) = (
        std::env::var("VEKTOR_TS_SPACE2_DIR"),
        std::env::var("VEKTOR_TS_SPACE2_ID"),
        std::env::var("VEKTOR_TS_USER_ID"),
    ) else {
        eprintln!("VEKTOR_TS_SPACE2_DIR / VEKTOR_TS_SPACE2_ID / VEKTOR_TS_USER_ID unset, skipped");
        return;
    };
    let config = Config { data_dir: Some(dir.clone()), ..Config::from_env() };
    let key = config.secrets_key().expect("secrets key");
    let platform = Platform::open(config).await.expect("platform");
    let s = platform.open_space_store(&space_id).await.expect("open space");
    let mut read = Map::new();

    let listing = list_documents(
        &s,
        ListDocumentsOptions { limit: Some(100), count_total: true, ..Default::default() },
    )
    .await
    .expect("list_documents");
    read.insert("documentTypes".into(), json!(listing.documents.iter().map(|d| (&d.slug, &d.document_type)).collect::<Vec<_>>()));
    let by_title = |title: &str| {
        listing
            .documents
            .iter()
            .find(|d| d.properties.get("title").and_then(Value::as_str) == Some(title))
            .map(|d| d.id.clone())
    };

    // Canvas (base file plus a live-edit segment).
    let canvas_id = by_title("Golden canvas").expect("canvas doc");
    record(&mut read, "canvasSnapshot", read_canvas_snapshot(&s, &canvas_id).await);
    record(&mut read, "canvasContent", get_document_content(&s, &canvas_id).await);

    // Content over the inline limit, and its revision.
    let big_id = by_title("Big").expect("big doc");
    let big = get_document_content(&s, &big_id).await.expect("big content").unwrap_or_default();
    read.insert("bigLength".into(), json!(big.len()));
    read.insert("bigTail".into(), json!(&big[big.len().saturating_sub(60)..]));
    let mut big_revisions = Vec::new();
    for rev in list_revision_metadata(&s, &big_id).await.expect("revisions") {
        let content = get_revision_content(&s, &big_id, rev.rev).await.expect("revision content");
        big_revisions.push(json!({ "rev": rev.rev, "length": content.map(|c| c.len()) }));
    }
    read.insert("bigRevisions".into(), json!(big_revisions));

    for title in ["Markdown converted", "Edited", "Golden workflow"] {
        let id = by_title(title).expect(title);
        record(&mut read, &format!("content:{title}"), get_document_content(&s, &id).await);
    }

    // Workflows.
    let workflow_id = by_title("Golden workflow").expect("workflow doc");
    record(&mut read, "schedules", list_workflow_schedules(&s).await);
    let runs = list_runs(&s, &ListRunsOptions { document_id: Some(workflow_id.clone()), ..Default::default() })
        .await;
    let run_ids: Vec<String> =
        runs.as_ref().map(|page| page.runs.iter().map(|(id, _)| id.clone()).collect()).unwrap_or_default();
    record(&mut read, "runs", runs.map(|page| format!("{page:?}")));
    let mut run_reads = Map::new();
    for run_id in &run_ids {
        let mut one = Map::new();
        let state = get_run_for_read(&s, run_id).await;
        let artifact: Option<String> =
            state.as_ref().ok().and_then(|r| r.as_ref()).and_then(|r| r.result_artifact_path.clone());
        record(&mut one, "state", state);
        record(&mut one, "resume", read_run_resume_state(&s, &key, run_id).await.map(|r| format!("{r:?}")));
        if let Some(path) = artifact {
            let bytes = platform.blobs.read(&space_id, &path).await;
            record(&mut one, "result", bytes.map(|b| b.map(|b| String::from_utf8_lossy(&b).into_owned())));
        }
        let logs = read_series_points(
            &s,
            &workflow_run_series_name(run_id),
            &ReadOptions { from: 0, to: i64::MAX / 2, limit: Some(100), ..Default::default() },
        )
        .await;
        record(&mut one, "logs", logs.map(|r| format!("{r:?}")));
        run_reads.insert(run_id.clone(), Value::Object(one));
    }
    read.insert("runReads".into(), Value::Object(run_reads));

    // Secrets, credentials.
    record(&mut read, "secrets", list_space_secrets(&s).await);
    record(&mut read, "secret:API_KEY", get_space_secret_value(&s, &key, "API_KEY").await);
    record(&mut read, "accessTokens", list_access_tokens(&s).await);
    record(&mut read, "shareLinks", list_share_links(&s, None).await);

    // Series.
    record(&mut read, "series", list_series(&s).await);
    let base = 1_796_126_400_000_i64; // 2026-12-01T12:00Z, where the seed's points start
    let from = base;
    let to = base + 2 * 86_400_000;
    record(
        &mut read,
        "seriesPoints",
        read_series_points(&s, "golden-metric", &ReadOptions { from, to, limit: Some(100), ..Default::default() })
            .await
            .map(|r| format!("{r:?}")),
    );
    record(
        &mut read,
        "seriesQuery",
        query_series(
            &s,
            "golden-metric",
            &SeriesQuery {
                from,
                to,
                where_: vec![],
                every: None,
                group_by: Some("host".into()),
                select: vec![
                    SeriesAggregate { function: AggregateFn::Count, column: String::new() },
                    SeriesAggregate { function: AggregateFn::Avg, column: "v".into() },
                    SeriesAggregate { function: AggregateFn::Max, column: "v".into() },
                ],
            },
            false,
        )
        .await,
    );

    // The rest.
    record(&mut read, "categories", list_categories(&s).await);
    let extract = |_: &[u8]| -> std::result::Result<Value, String> { Ok(json!({})) };
    let extensions = list_extensions(&s, true, &extract).await;
    let extension_id = extensions.as_ref().ok().and_then(|list| list.first().map(|e| e.id.clone()));
    record(&mut read, "extensions", extensions);
    if let Some(id) = extension_id {
        let package = get_extension_package(&s, &id).await.expect("package");
        read.insert("extensionPackageBytes".into(), json!(package.map(|p| p.len())));
    }
    record(&mut read, "chatChannels", list_channels(&s).await);
    if let Ok(chat_id) = std::env::var("VEKTOR_TS_CHAT_SESSION_ID") {
        record(&mut read, "chatSession", get_chat_session(&s, &chat_id).await);
        record(&mut read, "chatMessages", list_visible_chat_messages(&s, &chat_id, None, 50).await);
    }
    record(&mut read, "preferences", list_space_preferences(&s).await);

    std::fs::write(
        std::path::Path::new(&dir).join("core-read2.json"),
        serde_json::to_string_pretty(&read).unwrap(),
    )
    .unwrap();

    // Writes, for the TS server to read back.
    let mut wrote = Map::new();
    let canvas_new = create_id(IdType::Document);
    let snapshot = json!({
        "version": 1,
        "shapes": [
            { "id": "core-rect", "type": "geo", "frame": { "x": 0, "y": 0, "width": 200, "height": 100, "rotation": 0 },
              "style": { "color": "#fde68a" },
              "data": { "kind": "rect", "radius": 8, "strokeWidth": 0, "text": "From **core**\n\n- a\n- b" }, "updatedAt": 10 },
            { "id": "core-line", "type": "line", "frame": { "x": 0, "y": 0, "rotation": 0 }, "style": { "color": "#000" },
              "data": { "start": { "shape": "core-rect", "x": 0, "y": 0 }, "end": { "x": 300, "y": 300 } }, "updatedAt": 11 }
        ],
        "strokes": [
            { "id": "core-stroke", "kind": "freehand", "rotation": 0, "style": { "color": "#111", "width": 2 },
              "points": [{ "x": 1, "y": 2, "pressure": 0.5 }, { "x": 3, "y": 4, "pressure": 0.5 }], "updatedAt": 12 }
        ]
    });
    let stored = store_canvas_content(&s, &canvas_new, &snapshot.to_string()).await.expect("store canvas");
    let mut props = Map::new();
    props.insert("title".into(), json!("Core canvas"));
    let created = create_document(
        &s,
        &user_id,
        "core-canvas",
        stored,
        CreateDocumentOptions { document_type: Some("canvas".into()), properties: Some(props), ..Default::default() },
    )
    .await
    .expect("create canvas");
    wrote.insert("canvasId".into(), json!(created.meta.id));
    record(&mut wrote, "canvasReadBack", read_canvas_snapshot(&s, &created.meta.id).await);
    record(&mut wrote, "canvasMeta", get_document(&s, &created.meta.id).await);

    record(&mut wrote, "secret", upsert_space_secret(&s, &key, "CORE_SECRET", "from core ✓", &user_id, Some("core")).await);
    record(
        &mut wrote,
        "schedule",
        create_workflow_schedule(
            &s,
            CreateWorkflowSchedule {
                document_id: workflow_id.clone(),
                cron_expression: "*/15 9-17 * * 1-5".into(),
                timezone: Some("UTC".into()),
                inputs: Some(Map::from_iter([("from".to_owned(), json!("core"))])),
                enabled: Some(false),
                created_by: user_id.clone(),
            },
        )
        .await,
    );
    let token = create_access_token(
        &s,
        &CreateAccessTokenOptions {
            name: "Core token".into(),
            resource_type: ResourceType::Space,
            resource_id: space_id.clone(),
            permission: "viewer".into(),
            expires_at: None,
            created_by: user_id.clone(),
        },
    )
    .await;
    if let Ok((_, secret)) = &token {
        record(&mut wrote, "tokenLookup", lookup_access_token(&s, secret).await.map(|t| t.is_some()));
    }
    record(&mut wrote, "token", token.map(|(id, _)| id));
    record(
        &mut wrote,
        "category",
        create_category(
            &s,
            CategoryInput { name: "Core Cat".into(), slug: "core-cat".into(), color: Some("#ff0000".into()), ..Default::default() },
        )
        .await,
    );
    record(
        &mut wrote,
        "seriesDeclare",
        declare_series(
            &s,
            &SeriesDeclaration {
                name: "core-metric".into(),
                kind: "metric".into(),
                document_id: None,
                window_seconds: Some(3600),
                retention_days: Some(30),
                compact_after_segments: None,
                created_by: user_id.clone(),
            },
        )
        .await
        .map(|(row, _)| row),
    );
    let points: Vec<Value> = (0..10)
        .map(|i| json!({ "ts": base + 30 * 60_000 + i * 60_000, "type": "m", "fields": { "v": i * 10, "host": "core" } }))
        .collect();
    record(&mut wrote, "seriesAppend", append_points(&s, "core-metric", &points).await.map(|r| format!("{r:?}")));
    let session = create_chat_session(
        &s,
        NewChatSession {
            title: "Core chat".into(),
            created_by: user_id.clone(),
            source: ChatSessionSource::Chat,
            visibility: ChatVisibility::Private,
            access: ChatAccess::Editor,
            role_prompt: None,
            avatar: None,
            node: None,
            node_agent: None,
            managed_by: None,
            parent_session_id: None,
            thread_root_seq: None,
        },
    )
    .await;
    if let Ok(session) = &session {
        let mut message = NewChatMessage::new(ChatRole::User, "Hello from the core");
        message.author_id = Some(user_id.clone());
        record(&mut wrote, "chatMessage", append_chat_messages(&s, &session.id, vec![message]).await);
        record(&mut wrote, "chatMessages", list_visible_chat_messages(&s, &session.id, None, 10).await);
    }
    record(&mut wrote, "chatSession", session);

    std::fs::write(
        std::path::Path::new(&dir).join("core-wrote2.json"),
        serde_json::to_string_pretty(&wrote).unwrap(),
    )
    .unwrap();
}
