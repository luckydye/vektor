//! Reads and writes a space database the TS server wrote. Skipped unless
//! `VEKTOR_TS_SPACE_DIR` names a TS data directory (with `spaces/` and
//! `uploads/`) and `VEKTOR_TS_SPACE_ID` the space in it. Work on a copy: the
//! test writes. What it read goes to `$VEKTOR_TS_SPACE_DIR/core-read.json`.

use serde_json::{json, Map, Value};
use vektor_core::db::{create_id, IdType};
use vektor_core::documents::comments::{create_comment, list_comments};
use vektor_core::documents::property_store::{list_space_properties, patch_document_properties};
use vektor_core::documents::revisions::{get_revision_content, list_revision_metadata};
use vektor_core::documents::store::{
    create_document, get_document, get_document_content, list_documents, update_document,
    CreateDocumentOptions, ListDocumentsOptions,
};
use vektor_core::documents::stored_content::store_document_content;
use vektor_core::files::store::get_file_index_entry;
use vektor_core::platform::config::Config;
use vektor_core::platform::spaces::get_space;
use vektor_core::platform::state::Platform;
use vektor_core::space::audit_logs::get_recent_audit_logs;

/// The core side of the codec cross-check. Skipped unless `VEKTOR_CODEC_DIR`
/// names a directory the TS side filled (`<n>.in.html`, `<n>.ts.bin`,
/// `<n>.in.md`, `<n>.ts.body.bin`). Writes `<n>.core.html`, `<n>.core-from-ts.html`,
/// `<n>.core.bin`, and `<n>.core.body.bin` / `<n>.core-from-ts.md` for canvas bodies.
#[test]
fn codec_matches_ts() {
    use vektor_core::canvas::base::{body_from_markdown, body_markdown};
    use vektor_core::documents::serialization::{
        doc_from_content, doc_from_update, to_clean_html, CollaborationContentFormat,
    };
    use yrs::{ReadTxn, StateVector, Transact};

    let Ok(dir) = std::env::var("VEKTOR_CODEC_DIR") else {
        eprintln!("VEKTOR_CODEC_DIR unset, skipped");
        return;
    };
    let dir = std::path::Path::new(&dir);
    let write = |name: String, bytes: &[u8]| std::fs::write(dir.join(name), bytes).unwrap();
    for entry in std::fs::read_dir(dir).unwrap() {
        let file = entry.unwrap().file_name().into_string().unwrap();
        if let Some(name) = file.strip_suffix(".in.html") {
            let html = std::fs::read_to_string(dir.join(&file)).unwrap();
            let doc = doc_from_content(CollaborationContentFormat::Html, &html);
            write(format!("{name}.core.html"), to_clean_html(&doc).as_bytes());
            let update = doc.transact().encode_state_as_update_v1(&StateVector::default());
            write(format!("{name}.core.bin"), &update);
            let from_ts = std::fs::read(dir.join(format!("{name}.ts.bin"))).unwrap();
            let decoded = match doc_from_update(&from_ts) {
                Ok(doc) => to_clean_html(&doc),
                Err(e) => format!("ERROR: {e}"),
            };
            write(format!("{name}.core-from-ts.html"), decoded.as_bytes());
        } else if let Some(name) = file.strip_suffix(".in.md") {
            let md = std::fs::read_to_string(dir.join(&file)).unwrap();
            let body = body_from_markdown(&md, None).unwrap();
            write(format!("{name}.core.body.bin"), &body);
            write(format!("{name}.core.md"), body_markdown(Some(&body)).unwrap().as_bytes());
            let from_ts = std::fs::read(dir.join(format!("{name}.ts.body.bin"))).unwrap();
            let decoded = body_markdown(Some(&from_ts)).unwrap_or_else(|e| format!("ERROR: {e}"));
            write(format!("{name}.core-from-ts.md"), decoded.as_bytes());
        }
    }
}

#[tokio::test]
async fn reads_and_writes_a_ts_written_space() {
    let (Ok(dir), Ok(space_id)) =
        (std::env::var("VEKTOR_TS_SPACE_DIR"), std::env::var("VEKTOR_TS_SPACE_ID"))
    else {
        eprintln!("VEKTOR_TS_SPACE_DIR / VEKTOR_TS_SPACE_ID unset, skipped");
        return;
    };
    let config = Config { data_dir: Some(dir.clone()), ..Config::from_env() };
    let platform = Platform::open(config).await.expect("platform");
    let space = get_space(&platform, &space_id).await.expect("get_space").expect("space exists");
    let s = platform.open_space_store(&space_id).await.expect("open space");

    let listing = list_documents(
        &s,
        ListDocumentsOptions { limit: Some(100), count_total: true, ..Default::default() },
    )
    .await
    .expect("list_documents");
    assert_eq!(listing.total as usize, listing.documents.len());

    let mut documents = Map::new();
    for meta in &listing.documents {
        let id = meta.id.as_str();
        let comments = list_comments(&s, "document", id).await.expect("list_comments");
        let mut revisions = Vec::new();
        for rev in list_revision_metadata(&s, id).await.expect("list_revision_metadata") {
            let content = get_revision_content(&s, id, rev.rev).await.expect("revision content");
            revisions.push(json!({ "meta": rev, "content": content }));
        }
        documents.insert(
            meta.slug.clone(),
            json!({
                "document": get_document(&s, id).await.expect("get_document"),
                "content": get_document_content(&s, id).await.expect("content"),
                "comments": comments,
                "revisions": revisions,
            }),
        );
    }

    let (audit, _) = get_recent_audit_logs(&s, Some(100), None).await.expect("audit");
    let properties = list_space_properties(&s, None).await.expect("space properties");
    let uploads = vektor_core::blob::list_all_files(platform.blobs.as_ref(), &space_id, None)
        .await
        .expect("uploads");
    let mut files = Vec::new();
    for upload in &uploads {
        files.push(json!({
            "key": upload.key,
            "size": upload.size,
            "index": get_file_index_entry(&s, &upload.key).await.expect("file index"),
        }));
    }

    let read = json!({
        "space": space,
        "listingTotal": listing.total,
        "documents": documents,
        "audit": audit,
        "spaceProperties": properties,
        "files": files,
    });
    std::fs::write(
        std::path::Path::new(&dir).join("core-read.json"),
        serde_json::to_string_pretty(&read).unwrap(),
    )
    .unwrap();

    // Writes, for the TS server to read back.
    let author = listing.documents[0].created_by.clone();
    let parent = listing.documents.iter().find(|d| d.slug == "parent").expect("parent doc");
    let id = create_id(IdType::Document);
    let stored = store_document_content(&s, &id, "# Written by core\n\nHello **TS**. 🦀")
        .await
        .expect("store content");
    let mut props = Map::new();
    props.insert("title".into(), json!("Written by core"));
    props.insert("count".into(), json!(7));
    props.insert("labels".into(), json!(["x", "y"]));
    props.insert("when".into(), json!({ "value": "2027-01-02", "type": "date" }));
    let created = create_document(
        &s,
        &author,
        "written-by-core",
        stored,
        CreateDocumentOptions {
            parent_id: Some(parent.id.clone()),
            properties: Some(props),
            ..Default::default()
        },
    )
    .await
    .expect("create_document");
    update_document(&s, &created.meta.id, "# Written by core\n\nEdited by core.", None, None)
        .await
        .expect("update_document");
    let mut patch = Map::new();
    patch.insert("count".into(), json!(8));
    patch.insert("labels".into(), Value::Null);
    patch_document_properties(&s, &created.meta.id, &patch, Some(&author), None)
        .await
        .expect("patch properties");
    create_comment(&s, "document", &created.meta.id, "Core comment", &author, None, "text", Some("3"))
        .await
        .expect("create_comment");
    println!("written {}", created.meta.id);
}
