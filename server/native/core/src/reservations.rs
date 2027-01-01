use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

#[derive(Default)]
pub struct Transactions {
    next: AtomicU64,
    open: Mutex<HashMap<u64, vektor_core::space::SpaceHandle>>,
}

impl Transactions {
    pub fn open(&self, handle: vektor_core::space::SpaceHandle) -> u64 {
        let id = self.next.fetch_add(1, Ordering::Relaxed) + 1;
        self.open
            .lock()
            .expect("transactions poisoned")
            .insert(id, handle);
        id
    }

    pub fn get(&self, id: u64) -> Option<vektor_core::space::SpaceHandle> {
        self.open
            .lock()
            .expect("transactions poisoned")
            .get(&id)
            .cloned()
    }

    pub fn close(&self, id: u64) {
        self.open.lock().expect("transactions poisoned").remove(&id);
    }
}
