//! Port of `server/src/documents/yjsSeed.ts`.
//!
//! Deterministic initial document construction under a stable Yjs client id.
//! The seed callback must perform the same operations in the same order for the
//! same persisted content so the resulting `(clientID, clock)` ids stay stable.
//!
//! yrs fixes a document's client id at construction, so instead of swapping the
//! id on one doc (as the TS does) the seed runs on a doc pinned to
//! `SEED_CLIENT_ID`, and its state is applied to a fresh doc with a unique
//! client id. The structs keep the seed ids; later edits use the live id.

use yrs::updates::decoder::Decode;
use yrs::{ClientID, Doc, OffsetKind, Options, ReadTxn, StateVector, Transact, Update};

pub const SEED_CLIENT_ID: u64 = 1;

fn options(client_id: Option<u64>) -> Options {
    let mut options = Options::default();
    if let Some(id) = client_id {
        options.client_id = ClientID::new(id);
    }
    // Yjs counts text offsets in UTF-16 code units.
    options.offset_kind = OffsetKind::Utf16;
    options
}

/// A fresh doc pinned to the seed client id.
pub fn seeded_doc() -> Doc {
    Doc::with_options(options(Some(SEED_CLIENT_ID)))
}

/// A fresh doc with a unique client id (never the seed id).
pub fn live_doc() -> Doc {
    let mut opts = options(None);
    if opts.client_id.get() == SEED_CLIENT_ID {
        opts.client_id = ClientID::new(SEED_CLIENT_ID + 1);
    }
    Doc::with_options(opts)
}

/// Runs `seed` against a doc pinned to the seed client id and returns a live
/// doc (unique client id) holding exactly the state the seed produced.
pub fn with_pinned_yjs_seed<T>(seed: impl FnOnce(&Doc) -> T) -> (Doc, T) {
    let pinned = seeded_doc();
    let result = seed(&pinned);
    let update = pinned
        .transact()
        .encode_state_as_update_v1(&StateVector::default());
    let live = live_doc();
    if let Ok(update) = Update::decode_v1(&update) {
        let mut txn = live.transact_mut();
        let _ = txn.apply_update(update);
    }
    (live, result)
}
