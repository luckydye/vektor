//! Search: the query language, ranking, embeddings, the per-document search
//! index, and searching a space's documents (`documents`) or several spaces.

pub mod cross_space;
pub mod documents;
pub mod embedding;
pub mod indexing;
pub mod query;
pub mod ranking;
pub mod text;