use yrs::updates::decoder::Decode;
use yrs::{ClientID, Doc, OffsetKind, Options, ReadTxn, StateVector, Transact, Update};

pub const SEED_CLIENT_ID: u64 = 1;

fn options(client_id: Option<u64>) -> Options {
    let mut options = Options::default();
    if let Some(id) = client_id {
        options.client_id = ClientID::new(id);
    }
    options.offset_kind = OffsetKind::Utf16;
    options
}

pub fn seeded_doc() -> Doc {
    Doc::with_options(options(Some(SEED_CLIENT_ID)))
}

pub fn live_doc() -> Doc {
    let mut opts = options(None);
    if opts.client_id.get() == SEED_CLIENT_ID {
        opts.client_id = ClientID::new(SEED_CLIENT_ID + 1);
    }
    Doc::with_options(opts)
}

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
