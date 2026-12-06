//! Canvas, large content, workflows, secrets, credentials, series, categories,
//! extensions, chat sessions and preferences of a space the TS server wrote.
//! Skipped unless `VEKTOR_TS_SPACE2_DIR` (a TS data directory; use a copy, the
//! test writes), `VEKTOR_TS_SPACE2_ID` and `VEKTOR_TS_USER_ID` are set. The
//! secrets key comes from the usual env (`VEKTOR_AUTH_SECRET` / `AUTH_SECRET`).
//! With `VEKTOR_TS_CHAT_SESSION_ID` it also reads that session and its messages.
//! What it read goes to `core-read2.json`, what it wrote to `core-wrote2.json`.

use serde_json::{json, Map, Value};
use vektor_core::acl::access_tokens::{lookup_access_token, CreateAccessTokenOptions};
use vektor_core::acl::permissions::ResourceType;
use vektor_core::ai::chat_sessions::{
    ChatAccess, ChatRole, ChatSessionSource, ChatVisibility, NewChatMessage, NewChatSession,
};
use vektor_core::canvas::snapshot::store_canvas_content;
use vektor_core::db::{create_id, IdType};
use vektor_core::documents::categories::CategoryInput;
use vektor_core::documents::revisions::get_revision_content;
use vektor_core::documents::store::{CreateDocumentOptions, ListDocumentsOptions};
use vektor_core::jobs::run_store::{workflow_run_series_name, ListRunsOptions};
use vektor_core::jobs::workflow_schedules::CreateWorkflowSchedule;
use vektor_core::jobs::workflow_step_cache::read_run_resume_state;
use vektor_core::platform::config::Config;
use vektor_core::platform::deps::SpaceDeps;
use std::sync::Arc;
use vektor_core::platform::state::Platform;
use vektor_core::series::catalog::SeriesDeclaration;
use vektor_core::series::query::{AggregateFn, SeriesAggregate, SeriesQuery};
use vektor_core::series::store::{read_series_points, ReadOptions};
use vektor_core::space::extensions::get_extension_package;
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
    let deps = SpaceDeps::from_config(&config)
        .expect("deps")
        .with_manifests(Arc::new(|_: &[u8]| -> std::result::Result<Value, String> { Ok(json!({})) }));
    let platform = Platform::open(deps, config).await.expect("platform");
    let h = platform.space(&space_id).await.expect("open space");
    let s = h.store();
    let mut read = Map::new();

    let listing = h
        .documents()
        .list(ListDocumentsOptions { limit: Some(100), count_total: true, ..Default::default() })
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
    record(&mut read, "canvasSnapshot", h.canvas().snapshot(&canvas_id).await);
    record(&mut read, "canvasContent", h.documents().content(&canvas_id).await);

    // Content over the inline limit, and its revision.
    let big_id = by_title("Big").expect("big doc");
    let big = h.documents().content(&big_id).await.expect("big content").unwrap_or_default();
    read.insert("bigLength".into(), json!(big.len()));
    read.insert("bigTail".into(), json!(&big[big.len().saturating_sub(60)..]));
    let mut big_revisions = Vec::new();
    for rev in h.revisions().list(&big_id).await.expect("revisions") {
        let content = get_revision_content(s, &big_id, rev.rev).await.expect("revision content");
        big_revisions.push(json!({ "rev": rev.rev, "length": content.map(|c| c.len()) }));
    }
    read.insert("bigRevisions".into(), json!(big_revisions));

    for title in ["Markdown converted", "Edited", "Golden workflow"] {
        let id = by_title(title).expect(title);
        record(&mut read, &format!("content:{title}"), h.documents().content(&id).await);
    }

    // Workflows.
    let workflow_id = by_title("Golden workflow").expect("workflow doc");
    record(&mut read, "schedules", h.schedules().list().await);
    let runs = h.runs().list(&ListRunsOptions { document_id: Some(workflow_id.clone()), ..Default::default() })
        .await;
    let run_ids: Vec<String> =
        runs.as_ref().map(|page| page.runs.iter().map(|(id, _)| id.clone()).collect()).unwrap_or_default();
    record(&mut read, "runs", runs.map(|page| format!("{page:?}")));
    let mut run_reads = Map::new();
    for run_id in &run_ids {
        let mut one = Map::new();
        let state = h.runs().get(run_id).await;
        let artifact: Option<String> =
            state.as_ref().ok().and_then(|r| r.as_ref()).and_then(|r| r.result_artifact_path.clone());
        record(&mut one, "state", state);
        record(&mut one, "resume", read_run_resume_state(s, run_id).await.map(|r| format!("{r:?}")));
        if let Some(path) = artifact {
            let bytes = platform.blobs.read(&space_id, &path).await;
            record(&mut one, "result", bytes.map(|b| b.map(|b| String::from_utf8_lossy(&b).into_owned())));
        }
        let logs = read_series_points(
            s,
            &workflow_run_series_name(run_id),
            &ReadOptions { from: 0, to: i64::MAX / 2, limit: Some(100), ..Default::default() },
        )
        .await;
        record(&mut one, "logs", logs.map(|r| format!("{r:?}")));
        run_reads.insert(run_id.clone(), Value::Object(one));
    }
    read.insert("runReads".into(), Value::Object(run_reads));

    // Secrets, credentials.
    record(&mut read, "secrets", h.secrets().list().await);
    record(&mut read, "secret:API_KEY", h.secrets().value("API_KEY").await);
    record(&mut read, "accessTokens", h.access().tokens().await);
    record(&mut read, "shareLinks", h.access().share_links(None).await);

    // Series.
    record(&mut read, "series", h.series().list().await);
    let base = 1_796_126_400_000_i64; // 2026-12-01T12:00Z, where the seed's points start
    let from = base;
    let to = base + 2 * 86_400_000;
    record(
        &mut read,
        "seriesPoints",
        read_series_points(s, "golden-metric", &ReadOptions { from, to, limit: Some(100), ..Default::default() })
            .await
            .map(|r| format!("{r:?}")),
    );
    record(
        &mut read,
        "seriesQuery",
        h.series().query(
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
    record(&mut read, "categories", h.categories().list().await);
    let extensions = h.extensions().list(true).await;
    let extension_id = extensions.as_ref().ok().and_then(|list| list.first().map(|e| e.id.clone()));
    record(&mut read, "extensions", extensions);
    if let Some(id) = extension_id {
        let package = get_extension_package(s, &id).await.expect("package");
        read.insert("extensionPackageBytes".into(), json!(package.map(|p| p.len())));
    }
    record(&mut read, "chatChannels", h.chat().channels().await);
    if let Ok(chat_id) = std::env::var("VEKTOR_TS_CHAT_SESSION_ID") {
        record(&mut read, "chatSession", h.chat().get(&chat_id).await);
        record(&mut read, "chatMessages", h.chat().messages(&chat_id, None, 50).await);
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
    let stored = store_canvas_content(s, &canvas_new, &snapshot.to_string()).await.expect("store canvas");
    let mut props = Map::new();
    props.insert("title".into(), json!("Core canvas"));
    let created = h.documents().create(
        &user_id,
        "core-canvas",
        stored,
        CreateDocumentOptions { document_type: Some("canvas".into()), properties: Some(props), ..Default::default() },
    )
    .await
    .expect("create canvas");
    wrote.insert("canvasId".into(), json!(created.meta.id));
    record(&mut wrote, "canvasReadBack", h.canvas().snapshot(&created.meta.id).await);
    record(&mut wrote, "canvasMeta", h.documents().get(&created.meta.id).await);

    record(&mut wrote, "secret", h.secrets().set("CORE_SECRET", "from core ✓", &user_id, Some("core")).await);
    record(
        &mut wrote,
        "schedule",
        h.schedules().create(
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
    let token = h.access().create_token(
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
    if let Ok(created) = &token {
        record(&mut wrote, "tokenLookup", lookup_access_token(s, &created.token).await.map(|t| t.is_some()));
    }
    record(&mut wrote, "token", token.map(|created| created.id));
    record(
        &mut wrote,
        "category",
        h.categories().create(
            CategoryInput { name: "Core Cat".into(), slug: "core-cat".into(), color: Some("#ff0000".into()), ..Default::default() },
        )
        .await,
    );
    record(
        &mut wrote,
        "seriesDeclare",
        h.series().declare(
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
        .map(|declared| declared.series),
    );
    let points: Vec<Value> = (0..10)
        .map(|i| json!({ "ts": base + 30 * 60_000 + i * 60_000, "type": "m", "fields": { "v": i * 10, "host": "core" } }))
        .collect();
    record(&mut wrote, "seriesAppend", h.series().append("core-metric", &points).await.map(|r| format!("{r:?}")));
    let session = h.chat().create(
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
        record(&mut wrote, "chatMessage", h.chat().append(&session.id, vec![message]).await);
        record(&mut wrote, "chatMessages", h.chat().messages(&session.id, None, 10).await);
    }
    record(&mut wrote, "chatSession", session);

    std::fs::write(
        std::path::Path::new(&dir).join("core-wrote2.json"),
        serde_json::to_string_pretty(&wrote).unwrap(),
    )
    .unwrap();
}
