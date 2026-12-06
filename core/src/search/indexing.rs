//! What goes into a document's search index: the flattened text and its
//! embedding. The rows are read and written by `crate::search::documents`.
//! Port of `server/src/search/indexing.ts`.

use std::sync::Arc;

use serde_json::{Map, Value};

use crate::db::SpaceStore;
use crate::search::embedding::{
    build_document_search_text, embed_text, serialize_embedding, Embedder,
};
use crate::search::documents::{
    read_document_index_source, read_document_type, read_indexable_document_ids,
    read_stale_index_document_ids, write_document_index, DocumentIndex,
};
use crate::Result;
use crate::time;

fn content_is_indexed(doc_type: Option<&str>) -> bool {
    match doc_type {
        None => true,
        Some(t) => t == "document" || t == "record",
    }
}

/// Rebuild one document's index row from its content, properties and files.
pub async fn update_document_embedding(
    s: &SpaceStore,
    embedder: &dyn Embedder,
    document_id: &str,
) -> Result<()> {
    let meta = match read_document_type(s, document_id).await? {
        Some(meta) => meta,
        None => return Ok(()),
    };

    let source = match read_document_index_source(
        s,
        document_id,
        content_is_indexed(meta.as_deref()),
    )
    .await?
    {
        Some(source) => source,
        None => return Ok(()),
    };

    let file_text: String = source
        .files
        .iter()
        .map(|f| {
            let name = match &f.original_name {
                Some(name) => name.as_str(),
                None => f.path.as_str(),
            };
            match &f.extracted_text {
                Some(text) if !text.is_empty() => format!("[{}]\n{}", name, text),
                _ => format!("[{}]", name),
            }
        })
        .collect::<Vec<String>>()
        .join("\n\n");

    // The raw stored values: the TS indexes `Object.fromEntries(key -> value)`.
    let mut properties: Map<String, Value> = Map::new();
    for item in &source.properties {
        properties.insert(item.key.clone(), Value::String(item.value.clone()));
    }
    let search_text = build_document_search_text(
        &source.content,
        &properties,
        if file_text.is_empty() { None } else { Some(file_text.as_str()) },
    );

    let embedding = embed_text(embedder, &search_text).await?;
    write_document_index(
        s,
        document_id,
        &DocumentIndex {
            search_text,
            search_embedding: serialize_embedding(&embedding),
            search_embedding_model: embedder.model().to_string(),
            search_updated_at: time::now_secs(),
        },
    )
    .await
}

/// Start a search refresh without delaying or failing the document write. It
/// waits for the commit: embedding is external I/O and must not run inside one.
/// Spawns onto the ambient tokio runtime; a failure is logged, never raised.
pub fn schedule_document_search_refresh(
    s: &SpaceStore,
    embedder: Arc<dyn Embedder>,
    document_id: &str,
) {
    let document_id = document_id.to_string();
    s.after_commit(move |committed: &SpaceStore| {
        let committed = committed.clone();
        tokio::spawn(async move {
            if let Err(error) =
                update_document_embedding(&committed, embedder.as_ref(), &document_id).await
            {
                eprintln!(
                    "Failed to refresh document search (space {}, document {}): {}",
                    committed.space_id, document_id, error
                );
            }
        });
    });
}

pub async fn rebuild_search_index(s: &SpaceStore, embedder: &dyn Embedder) -> Result<()> {
    for document_id in read_indexable_document_ids(s).await? {
        update_document_embedding(s, embedder, &document_id).await?;
    }
    Ok(())
}

/// Catch up documents that are unindexed or indexed by an older model. Silent
/// when the embedding runtime is unavailable: search falls back to keywords.
pub async fn refresh_stale_document_indexes(s: &SpaceStore, embedder: &dyn Embedder) {
    let outcome: Result<()> = async {
        let stale_ids = read_stale_index_document_ids(s, embedder.model()).await?;
        for document_id in stale_ids {
            update_document_embedding(s, embedder, &document_id).await?;
        }
        Ok(())
    }
    .await;
    // Embedding runtime unavailable: skip catch-up indexing.
    let _ = outcome;
}
