use std::sync::atomic::{AtomicU64, Ordering};

static CANDIDATES: AtomicU64 = AtomicU64::new(0);
static EMBEDDING_BYTES: AtomicU64 = AtomicU64::new(0);
static PENDING_EMBEDDINGS: AtomicU64 = AtomicU64::new(0);

/// Process-wide search work, for metrics.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SearchStats {
    /// Document rows scored by query searches.
    pub candidates: u64,
    /// Stored embedding text read by query searches, in bytes.
    pub embedding_bytes: u64,
    /// Texts waiting for or inside the embedding model.
    pub pending_embeddings: u64,
}

/// Counts one text as pending until it is dropped.
pub struct PendingEmbedding(());

impl PendingEmbedding {
    pub fn start() -> Self {
        PENDING_EMBEDDINGS.fetch_add(1, Ordering::Relaxed);
        Self(())
    }
}

impl Drop for PendingEmbedding {
    fn drop(&mut self) {
        PENDING_EMBEDDINGS.fetch_sub(1, Ordering::Relaxed);
    }
}

pub fn record_search_scan(candidates: u64, embedding_bytes: u64) {
    CANDIDATES.fetch_add(candidates, Ordering::Relaxed);
    EMBEDDING_BYTES.fetch_add(embedding_bytes, Ordering::Relaxed);
}

pub fn search_stats() -> SearchStats {
    SearchStats {
        candidates: CANDIDATES.load(Ordering::Relaxed),
        embedding_bytes: EMBEDDING_BYTES.load(Ordering::Relaxed),
        pending_embeddings: PENDING_EMBEDDINGS.load(Ordering::Relaxed),
    }
}
