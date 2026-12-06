use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

use vektor_core::ai::usage::AiTokenReservation;

#[derive(Default)]
pub struct Reservations {
    next: AtomicU64,
    by_space: Mutex<HashMap<String, HashMap<u64, AiTokenReservation>>>,
}

impl Reservations {
    pub fn insert(&self, space_id: &str, reservation: AiTokenReservation) -> u64 {
        let id = self.next.fetch_add(1, Ordering::Relaxed) + 1;
        self.by_space
            .lock()
            .expect("reservations poisoned")
            .entry(space_id.to_owned())
            .or_default()
            .insert(id, reservation);
        id
    }

    pub fn take(&self, space_id: &str, id: u64) -> Option<AiTokenReservation> {
        let mut by_space = self.by_space.lock().expect("reservations poisoned");
        let reservations = by_space.get_mut(space_id)?;
        let reservation = reservations.remove(&id);
        if reservations.is_empty() {
            by_space.remove(space_id);
        }
        reservation
    }
}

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
