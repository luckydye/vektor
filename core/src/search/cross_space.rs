//! Searching the spaces around the one the user is in. Every space is its own
//! database, so this fans out over them and merges what comes back; the bar a
//! foreign hit has to clear is `RankingOptions::strict` in `search::ranking`.
//! Port of `server/src/search/crossSpace.ts`.
//!
//! Authorization is not here: the TS lists the user's spaces and keeps those
//! where they hold a space-wide viewer role (`canView`). The caller does that
//! and passes the resulting `spaces`; this module only searches them.

use async_trait::async_trait;
use futures::StreamExt;
use serde::Serialize;

use crate::db::SpaceStore;
use crate::search::embedding::{embed_search_query, Embedder};
use crate::search::documents::{search_documents, PropertyFilter, SearchDocumentsOptions, SearchResult};
use crate::Result;

/// A hint that matches exist elsewhere, not a second result list.
const MAX_RESULTS: usize = 5;
/// Per space, so that one space cannot crowd the others out of that hint.
const MAX_PER_SPACE: usize = 2;
/// Spaces searched at once: each is a scan of that space's documents.
const SPACE_CONCURRENCY: usize = 4;

/// What a result needs to say about the space it came from.
#[derive(Debug, Clone)]
pub struct SpaceRef {
    pub id: String,
    pub name: String,
    pub slug: String,
}

/// Opens another space's store (the TS `openSpaceStore(platform, spaceId)`).
#[async_trait]
pub trait SpaceOpener: Send + Sync {
    async fn open_space_store(&self, space_id: &str) -> Result<SpaceStore>;
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CrossSpaceSearchResult {
    #[serde(flatten)]
    pub result: SearchResult,
    pub space_id: String,
    pub space_name: String,
    pub space_slug: String,
}

#[derive(Debug, Clone, Default)]
pub struct CrossSpaceSearchOptions {
    /// The space the user is searching in, whose own results are shown already.
    pub exclude_space_id: Option<String>,
    pub filters: Vec<PropertyFilter>,
}

async fn search_space(
    opener: &dyn SpaceOpener,
    embedder: &dyn Embedder,
    space: &SpaceRef,
    query: &str,
    query_embedding: &Option<Vec<f64>>,
    filters: &[PropertyFilter],
) -> Result<Vec<CrossSpaceSearchResult>> {
    let store = opener.open_space_store(&space.id).await?;
    // No stale-index catch-up: embedding another space's documents is work the
    // searcher did not ask for, and writes there refresh their own index anyway.
    let page = search_documents(
        &store,
        embedder,
        None,
        query,
        &SearchDocumentsOptions {
            limit: Some(MAX_PER_SPACE),
            filters: filters.to_vec(),
            strict: true,
            query_embedding: Some(query_embedding.clone()),
            ..SearchDocumentsOptions::default()
        },
    )
    .await?;

    // No branding here: the client already holds every space it can reach.
    Ok(page
        .results
        .into_iter()
        .map(|result| CrossSpaceSearchResult {
            result,
            space_id: space.id.clone(),
            space_name: space.name.clone(),
            space_slug: space.slug.clone(),
        })
        .collect())
}

/// The best matches for `query` across `spaces` (already restricted by the
/// caller to those the user may search), ranked against each other. Needs a
/// real query: with filters alone there is nothing to rank a foreign document
/// by, and every space would answer with its newest documents.
pub async fn search_other_spaces(
    opener: &dyn SpaceOpener,
    embedder: &dyn Embedder,
    spaces: &[SpaceRef],
    query: &str,
    options: &CrossSpaceSearchOptions,
) -> Result<Vec<CrossSpaceSearchResult>> {
    if query.trim().is_empty() {
        return Ok(Vec::new());
    }

    let spaces: Vec<&SpaceRef> = spaces
        .iter()
        .filter(|space| options.exclude_space_id.as_deref() != Some(space.id.as_str()))
        .collect();
    if spaces.is_empty() {
        return Ok(Vec::new());
    }

    // One vector for every space, and embedding is native compute.
    let query_embedding = embed_search_query(embedder, query).await;

    let per_space: Vec<Vec<CrossSpaceSearchResult>> = futures::stream::iter(spaces)
        .map(|space| {
            let query_embedding = &query_embedding;
            async move {
                match search_space(
                    opener,
                    embedder,
                    space,
                    query,
                    query_embedding,
                    &options.filters,
                )
                .await
                {
                    Ok(found) => found,
                    Err(error) => {
                        // One unreachable space must not take the whole search down with it.
                        eprintln!("Cross-space search skipped a space ({}): {}", space.id, error);
                        Vec::new()
                    }
                }
            }
        })
        .buffer_unordered(SPACE_CONCURRENCY)
        .collect()
        .await;

    let mut found: Vec<CrossSpaceSearchResult> = per_space.into_iter().flatten().collect();
    found.sort_by(|left, right| {
        left.result.rank.partial_cmp(&right.result.rank).unwrap_or(std::cmp::Ordering::Equal)
    });
    found.truncate(MAX_RESULTS);
    Ok(found)
}
