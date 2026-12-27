use std::sync::Arc;

use async_trait::async_trait;
use serde_json::json;
use vektor_core::blob::bytes_stream;
use vektor_core::documents::filters::PropertyValueFilter;
use vektor_core::documents::store::CreateDocumentOptions;
use vektor_core::files::ingest::NewUpload;
use vektor_core::search::documents::{
    PropertyFilter, PropertyRangeFilter, SearchDocumentsOptions, SearchPage,
};
use vektor_core::search::embedding::Embedder;
use vektor_core::{Error, Result};

use crate::{deps, object, TestSpace, MINUTE};

/// Knows one pair of synonyms, so only a semantic match can connect them.
struct Synonyms;

#[async_trait]
impl Embedder for Synonyms {
    fn model(&self) -> &str {
        "synonyms"
    }

    async fn embed(&self, texts: &[String]) -> Result<Vec<Vec<f32>>> {
        let animal = |text: &String| text.contains("kitten") || text.contains("feline");
        Ok(texts.iter().map(|text| if animal(text) { vec![1.0, 0.0] } else { vec![0.0, 1.0] }).collect())
    }
}

async fn write(space: &TestSpace, title: &str, content: &str, properties: serde_json::Value) -> String {
    let mut properties = object(properties);
    properties.insert("title".into(), json!(title));
    let options = CreateDocumentOptions { properties: Some(properties), ..Default::default() };
    space.advance(MINUTE);
    space.documents().create(title, content, options).await.unwrap().meta.id
}

fn ids(page: &SearchPage) -> Vec<&str> {
    page.results.iter().map(|result| result.id.as_str()).collect()
}

fn is(key: &str, value: &str) -> PropertyFilter {
    PropertyFilter::Value(PropertyValueFilter { key: key.into(), value: Some(value.into()) })
}

#[tokio::test]
async fn words_are_found_only_in_what_the_reader_may_see() {
    let space = TestSpace::new().await;
    let report = write(&space, "Report", "<p>The quarterly invoice total</p>", json!({})).await;
    let hidden = write(&space, "Hidden", "<p>Another invoice</p>", json!({})).await;
    write(&space, "Lunch", "<p>Soup</p>", json!({})).await;

    let everything = space.search().query(None, "invoice", &Default::default()).await.unwrap();
    assert_eq!(everything.results.len(), 2);
    let page = space.search().query(Some(&[report.clone()]), "invoice", &Default::default()).await.unwrap();
    assert_eq!(ids(&page), [report.as_str()]);
    assert!(page.results[0].snippet.contains("<mark>invoice</mark>"), "{}", page.results[0].snippet);
    assert!(space.search().query(Some(&[]), "invoice", &Default::default()).await.unwrap().results.is_empty());

    space.documents().archive(&hidden, None).await.unwrap();
    let live = space.search().query(None, "invoice", &Default::default()).await.unwrap();
    assert_eq!(ids(&live), [report.as_str()]);
}

#[tokio::test]
async fn filters_select_by_value_date_and_parent() {
    let space = TestSpace::new().await;
    let january = write(&space, "January", "", json!({ "Status": "open", "due": "2026-01-10" })).await;
    let february = write(&space, "February", "", json!({ "Status": "open", "due": "2026-02-10" })).await;
    let closed = write(&space, "Closed", "", json!({ "Status": "closed", "due": "2026-01-20" })).await;
    let search = |filters: Vec<PropertyFilter>, limit, cursor| {
        let options = SearchDocumentsOptions { filters, limit: Some(limit), cursor, ..Default::default() };
        let space = &space;
        async move { space.search().query(None, "", &options).await }
    };

    let open = search(vec![is("status", "OPEN")], 10, None).await.unwrap();
    assert_eq!(ids(&open), [february.as_str(), january.as_str()]);
    let within = |from: &str, before: &str| {
        PropertyFilter::Range(PropertyRangeFilter {
            key: "due".into(),
            from: Some(from.into()),
            before: Some(before.into()),
        })
    };
    let due = search(vec![within("2026-01-01", "2026-02-01")], 10, None).await.unwrap();
    assert_eq!(ids(&due), [closed.as_str(), january.as_str()]);
    assert!(matches!(search(vec![within("soon", "2026-02-01")], 10, None).await, Err(Error::Invalid(_))));

    let first = search(vec![is("status", "open")], 1, None).await.unwrap();
    let second = search(vec![is("status", "open")], 1, first.next_cursor.clone()).await.unwrap();
    assert_eq!((ids(&first), ids(&second)), (vec![february.as_str()], vec![january.as_str()]));
    assert!(second.next_cursor.is_none());

    space.documents().set_parent(&january, Some(&closed), None).await.unwrap();
    let below = SearchDocumentsOptions { parent_id: Some(closed.clone()), ..Default::default() };
    assert_eq!(ids(&space.search().query(None, "", &below).await.unwrap()), [january.as_str()]);
}

#[tokio::test]
async fn a_text_search_filters_by_keys_in_any_case() {
    let space = TestSpace::new().await;
    let open = write(&space, "Open", "<p>invoice</p>", json!({ "Übersicht": "open" })).await;
    write(&space, "Closed", "<p>invoice</p>", json!({ "Übersicht": "closed" })).await;
    let options = SearchDocumentsOptions { filters: vec![is("übersicht", "open")], ..Default::default() };
    assert_eq!(ids(&space.search().query(None, "invoice", &options).await.unwrap()), [open.as_str()]);
}

#[tokio::test]
async fn the_text_of_uploads_is_searchable() {
    let space = TestSpace::new().await;
    let id = space.document("page").await;
    let upload = NewUpload {
        original_name: "terms.txt".into(),
        reference_id: Some(id.clone()),
        mime_type: Some("text/plain".into()),
    };
    let body = bytes_stream(b"The warranty lasts two years".to_vec());
    let stored = space.files().store_upload(upload, body).await.unwrap();
    let page = space.search().query(Some(&[id]), "warranty", &Default::default()).await.unwrap();
    assert_eq!(ids(&page), [stored.key.as_str()]);
    let other = space.search().query(Some(&["doc_other".into()]), "warranty", &Default::default()).await;
    assert!(other.unwrap().results.is_empty());
}

#[tokio::test]
async fn indexed_documents_are_found_by_meaning() {
    let space = TestSpace::with_deps(deps().with_embedder(Arc::new(Synonyms))).await;
    let kitten = write(&space, "Pets", "<p>Our kitten</p>", json!({})).await;
    write(&space, "Soup", "<p>Tomatoes</p>", json!({})).await;
    let search = || async { space.search().query(None, "feline", &Default::default()).await.unwrap() };
    assert!(search().await.results.is_empty(), "nothing is indexed yet");

    space.search().index_stale_documents().await.unwrap();
    assert_eq!(ids(&search().await), [kitten.as_str()]);

    space.advance(MINUTE);
    space.documents().update(&kitten, "<p>Our dog</p>", None, None).await.unwrap();
    space.search().index_document(&kitten).await.unwrap();
    assert!(search().await.results.is_empty());

    space.documents().update(&kitten, "<p>Our kitten</p>", None, None).await.unwrap();
    space.search().rebuild().await.unwrap();
    assert_eq!(ids(&search().await), [kitten.as_str()]);
}

#[tokio::test]
async fn rebuilding_needs_an_embedder() {
    let space = TestSpace::new().await;
    assert!(space.search().rebuild().await.is_err());
}

#[tokio::test]
async fn one_query_vector_serves_several_searches() {
    let space = TestSpace::with_deps(deps().with_embedder(Arc::new(Synonyms))).await;
    let kitten = write(&space, "Pets", "<p>Our kitten</p>", json!({})).await;
    write(&space, "Soup", "<p>Tomatoes</p>", json!({})).await;
    space.search().index_stale_documents().await.unwrap();
    let query_embedding = space.platform.embed_query("feline").await.unwrap();
    assert_eq!(query_embedding, Some(vec![1.0, 0.0]));
    let options = SearchDocumentsOptions { query_embedding, ..Default::default() };
    let page = space.search().query(None, "unknown", &options).await.unwrap();
    assert_eq!(ids(&page), [kitten.as_str()]);

    let keywords_only = TestSpace::new().await;
    assert_eq!(keywords_only.platform.embed_query("feline").await.unwrap(), None);
}

struct Broken;

#[async_trait]
impl Embedder for Broken {
    fn model(&self) -> &str {
        "broken"
    }

    async fn embed(&self, _texts: &[String]) -> Result<Vec<Vec<f32>>> {
        Err(Error::other("the model is gone"))
    }
}

#[tokio::test]
async fn a_failing_embedder_fails_the_search() {
    let space = TestSpace::with_deps(deps().with_embedder(Arc::new(Broken))).await;
    write(&space, "Pets", "<p>Our kitten</p>", json!({})).await;
    let error = space.search().query(None, "kitten", &Default::default()).await.unwrap_err();
    assert!(error.to_string().contains("the model is gone"));
}

#[cfg(feature = "local-embeddings")]
#[tokio::test]
async fn the_local_model_finds_documents_by_meaning() {
    use vektor_core::search::local::LocalEmbedder;

    let space = TestSpace::with_deps(deps().with_embedder(Arc::new(LocalEmbedder::default()))).await;
    let kitten = write(&space, "Pets", "<p>The kitten sleeps on the sofa</p>", json!({})).await;
    write(&space, "Taxes", "<p>Quarterly revenue report</p>", json!({})).await;
    write(&space, "Servers", "<p>Restart the database after the upgrade</p>", json!({})).await;
    write(&space, "Soup", "<p>Simmer tomatoes and basil</p>", json!({})).await;
    space.search().index_stale_documents().await.unwrap();
    let page = space.search().query(None, "cat napping", &Default::default()).await.unwrap();
    assert_eq!(ids(&page), [kitten.as_str()]);
}
