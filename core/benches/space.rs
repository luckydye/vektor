//! Phase 1 of the data design (docs/vektor-core-data-design.md): the cost of
//! today's hot operations on a large generated space.
//!
//! The space is generated once into `target/bench-space` (100k documents in a
//! tree of fan-out 10 plus a 64-deep chain, 10 properties each = 1M property
//! rows, 10 categories, ~1k document grants) and reused; delete the directory to
//! regenerate. Run: `cargo bench --bench space`.

use std::path::PathBuf;

use criterion::{criterion_group, criterion_main, BatchSize, Criterion};
use serde_json::{json, Map, Value};
use tokio::runtime::Runtime;

use vektor_core::acl::store::list_document_grant_chain;
use vektor_core::ai::chat_sessions::{ChatRole, NewChatMessage};
use vektor_core::platform::config::Config;
use vektor_core::platform::locator::SpaceLocation;
use vektor_core::platform::spaces::{create_space, NewSpace};
use vektor_core::platform::state::Platform;
use vektor_core::search::documents::{PropertyFilter, PropertyValueFilter, SearchDocumentsOptions};
use vektor_core::search::embedding::Embedder;
use vektor_core::space::SpaceHandle;

const SPACE_ID: &str = "space_bench";
const USER: &str = "user_bench";
const DOCS: i64 = 100_000;
const CHAIN: i64 = 64;
/// The deepest document of the chain.
const DEEP_DOC: &str = "doc_chain_63";
/// A document in the middle of the fan-out tree (depth 4).
const MID_DOC: &str = "doc_b5000";
const CHAT_SESSION: &str = "chat_bench";

struct NoEmbedder;

#[async_trait::async_trait]
impl Embedder for NoEmbedder {
    fn model(&self) -> &str {
        "none"
    }
    async fn embed(&self, _texts: &[String]) -> vektor_core::Result<Vec<Vec<f32>>> {
        Ok(Vec::new())
    }
}

fn bench_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("target").join("bench-space")
}

fn config() -> Config {
    Config { data_dir: Some(bench_dir().to_string_lossy().into_owned()), in_memory_db: false, ..Config::in_memory() }
}

/// Bulk rows straight in SQL: generating through the API would take an hour.
const GENERATE: &[&str] = &[
    "INSERT INTO document (id, slug, type, archived, readonly, parent_id, created_at, updated_at, created_by, current_rev, change_seq, content)
     WITH RECURSIVE seq(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM seq WHERE i < 99999)
     SELECT 'doc_b' || i, 'doc-' || i, 'page', 0, 0,
            CASE WHEN i = 0 THEN NULL ELSE 'doc_b' || ((i - 1) / 10) END,
            1700000000 + i, 1700000000 + i * 7 % 100000, 'user_bench', 1, 1,
            '<p>Document ' || i || ' of the benchmark space.</p>'
     FROM seq",
    "INSERT INTO document (id, slug, type, archived, readonly, parent_id, created_at, updated_at, created_by, current_rev, change_seq, content)
     WITH RECURSIVE seq(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM seq WHERE i < 63)
     SELECT 'doc_chain_' || i, 'chain-' || i, 'page', 0, 0,
            CASE WHEN i = 0 THEN 'doc_b0' ELSE 'doc_chain_' || (i - 1) END,
            1700000000, 1700000000, 'user_bench', 1, 1, '<p>Chain ' || i || '</p>'
     FROM seq",
    "INSERT INTO property (id, document_id, key, value, type, created_at, updated_at)
     WITH RECURSIVE seq(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM seq WHERE i < 99999),
     keys(k) AS (VALUES ('status'), ('priority'), ('category'), ('due'), ('owner'), ('k0'), ('k1'), ('k2'), ('k3'), ('k4'))
     SELECT 'prop_' || i || '_' || k, 'doc_b' || i, k,
            CASE k
              WHEN 'status' THEN CASE i % 3 WHEN 0 THEN 'todo' WHEN 1 THEN 'doing' ELSE 'done' END
              WHEN 'priority' THEN CAST(i % 5 AS TEXT)
              WHEN 'category' THEN 'cat-' || (i % 10)
              WHEN 'due' THEN date('2026-01-01', '+' || (i % 365) || ' days')
              WHEN 'owner' THEN 'user_' || (i % 50)
              ELSE 'value ' || (i % 1000)
            END,
            CASE k WHEN 'due' THEN 'date' ELSE NULL END,
            1700000000, 1700000000
     FROM seq, keys",
    "INSERT INTO category (id, name, slug, \"order\", created_at, updated_at)
     WITH RECURSIVE seq(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM seq WHERE i < 9)
     SELECT 'cat_' || i, 'Category ' || i, 'cat-' || i, i, 1700000000, 1700000000 FROM seq",
    "INSERT INTO acl (resource_type, resource_id, user_id, group_id, permission, created_at, updated_at)
     WITH RECURSIVE seq(i) AS (SELECT 0 UNION ALL SELECT i + 100 FROM seq WHERE i < 99900)
     SELECT 'document', 'doc_b' || i, 'user_' || (i % 50), NULL, 'editor', 1700000000, 1700000000 FROM seq",
    "INSERT INTO acl (resource_type, resource_id, user_id, group_id, permission, created_at, updated_at)
     VALUES ('document_tree', 'doc_chain_10', 'user_bench', NULL, 'editor', 1700000000, 1700000000)",
    "INSERT INTO chat_session (id, title, created_by, created_at, updated_at)
     VALUES ('chat_bench', 'Bench', 'user_bench', 1700000000, 1700000000)",
];

async fn open_space() -> (Platform, SpaceHandle) {
    let marker = bench_dir().join("generated");
    let platform = Platform::open(config()).await.expect("platform");
    if !marker.exists() {
        let _ = std::fs::remove_dir_all(bench_dir());
        std::fs::create_dir_all(bench_dir()).unwrap();
        let platform = Platform::open(config()).await.expect("platform");
        let file = config().local_spaces_directory().join(format!("{SPACE_ID}.db"));
        let new = NewSpace { id: SPACE_ID, name: "Bench", slug: "bench", created_by: USER, ..Default::default() };
        create_space(&platform, &SpaceLocation::File(file), new).await.expect("create space");
        let space = platform.space(SPACE_ID).await.expect("space");
        let started = std::time::Instant::now();
        for sql in GENERATE {
            space.store().db.execute(sql, vektor_core::params![]).await.expect(sql);
        }
        space.store().db.execute("ANALYZE", vektor_core::params![]).await.expect("analyze");
        eprintln!("generated {DOCS} documents + {CHAIN} chain, 1M properties in {:?}", started.elapsed());
        std::fs::write(&marker, b"").unwrap();
        drop(space);
        platform.close_space(SPACE_ID);
    }
    let space = platform.space(SPACE_ID).await.expect("space");
    (platform, space)
}

fn filter(key: &str, value: &str) -> PropertyFilter {
    PropertyFilter::Value(PropertyValueFilter { key: key.into(), value: Some(value.into()) })
}

fn reads(c: &mut Criterion) {
    let rt = Runtime::new().unwrap();
    let (_platform, space) = rt.block_on(open_space());
    let space = &space;
    let mut g = c.benchmark_group("read");

    g.bench_function("open_document", |b| {
        b.to_async(&rt).iter(|| async {
            let meta = space.documents().get(MID_DOC).await.unwrap().unwrap();
            let content = space.documents().content(MID_DOC).await.unwrap().unwrap();
            (meta, content)
        })
    });
    g.bench_function("children_of_mid_doc", |b| {
        b.to_async(&rt).iter(|| async { space.documents().children(MID_DOC, None, Default::default()).await.unwrap() })
    });
    g.bench_function("list_documents_page", |b| {
        b.to_async(&rt).iter(|| async {
            space
                .documents()
                .list(vektor_core::documents::store::ListDocumentsOptions { limit: Some(50), ..Default::default() })
                .await
                .unwrap()
        })
    });
    g.bench_function("breadcrumbs_depth_64", |b| {
        b.to_async(&rt).iter(|| async { space.documents().breadcrumbs(DEEP_DOC).await.unwrap() })
    });
    g.bench_function("list_category_page", |b| {
        let options =
            SearchDocumentsOptions { limit: Some(50), filters: vec![filter("category", "cat-3")], ..Default::default() };
        b.to_async(&rt).iter(|| async { space.search().query(&NoEmbedder, None, "", &options).await.unwrap() })
    });
    g.bench_function("filter_two_props_sorted_page", |b| {
        let options = SearchDocumentsOptions {
            limit: Some(50),
            filters: vec![filter("status", "done"), filter("priority", "2")],
            ..Default::default()
        };
        b.to_async(&rt).iter(|| async { space.search().query(&NoEmbedder, None, "", &options).await.unwrap() })
    });
    g.bench_function("property_keys", |b| {
        b.to_async(&rt).iter(|| async { space.documents().properties(None).await.unwrap() })
    });
    g.bench_function("grant_chain_depth_64", |b| {
        b.to_async(&rt).iter(|| async { list_document_grant_chain(space.store(), DEEP_DOC, USER, &[]).await.unwrap() })
    });
    g.finish();
}

fn writes(c: &mut Criterion) {
    let rt = Runtime::new().unwrap();
    let (_platform, space) = rt.block_on(open_space());
    let space = &space;
    let mut g = c.benchmark_group("write");

    let mut n = 0u64;
    g.bench_function("patch_properties", |b| {
        b.to_async(&rt).iter(|| {
            n += 1;
            let mut patch = Map::new();
            patch.insert("k0".into(), Value::from(format!("patched {n}")));
            async move { space.documents().patch_properties(MID_DOC, &patch, Some(USER), None).await.unwrap() }
        })
    });
    g.bench_function("append_chat_message", |b| {
        b.to_async(&rt).iter(|| async {
            let message = NewChatMessage::new(ChatRole::User, "a benchmark message of ordinary length");
            space.chat().append(CHAT_SESSION, vec![message]).await.unwrap()
        })
    });
    g.sample_size(10);
    let mut series = 0u64;
    g.bench_function("ingest_10k_points_in_1k_batches", |b| {
        b.to_async(&rt).iter_batched(
            || {
                series += 1;
                let now = vektor_core::time::now_ms();
                let points: Vec<Value> = (0..10_000)
                    .map(|i| json!({ "ts": now - 3_600_000 + i * 300, "type": "tick", "v": i }))
                    .collect();
                (format!("bench.series.{series}"), points)
            },
            |(name, points)| async move {
                let declaration = vektor_core::series::catalog::SeriesDeclaration {
                    name: name.clone(),
                    kind: "log".into(),
                    document_id: None,
                    window_seconds: None,
                    retention_days: None,
                    compact_after_segments: None,
                    created_by: USER.into(),
                };
                space.series().declare(&declaration).await.unwrap();
                for batch in points.chunks(1000) {
                    space.series().ingest(&name, batch).await.unwrap();
                }
            },
            BatchSize::PerIteration,
        )
    });
    g.finish();
}

criterion_group!(benches, reads, writes);
criterion_main!(benches);
