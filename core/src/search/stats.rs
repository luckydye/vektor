use std::sync::atomic::{AtomicU64, Ordering};

static CANDIDATES: AtomicU64 = AtomicU64::new(0);
static EMBEDDING_BYTES: AtomicU64 = AtomicU64::new(0);

/// Process-wide totals of the work query searches did, for metrics.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SearchStats {
    /// Document rows scored by query searches.
    pub candidates: u64,
    /// Stored embedding text read by query searches, in bytes.
    pub embedding_bytes: u64,
}

pub fn record_search_scan(candidates: u64, embedding_bytes: u64) {
    CANDIDATES.fetch_add(candidates, Ordering::Relaxed);
    EMBEDDING_BYTES.fetch_add(embedding_bytes, Ordering::Relaxed);
}

pub fn search_stats() -> SearchStats {
    SearchStats {
        candidates: CANDIDATES.load(Ordering::Relaxed),
        embedding_bytes: EMBEDDING_BYTES.load(Ordering::Relaxed),
    }
}
