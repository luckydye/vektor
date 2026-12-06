use std::any::{Any, TypeId};
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};

use crate::platform::deps::SpaceDeps;
use crate::time::{Clock, SystemClock};

type Slots = Mutex<HashMap<TypeId, Arc<dyn Any + Send + Sync>>>;

fn slot<T: Default + Send + Sync + 'static>(slots: &Slots) -> Arc<T> {
    let mut map = slots.lock().expect("state poisoned");
    let entry = map.entry(TypeId::of::<T>()).or_insert_with(|| Arc::new(T::default()));
    entry.clone().downcast::<T>().expect("state slot holds its own type")
}

#[derive(Default)]
pub(crate) struct ChangeCounters {
    pub(crate) tree: AtomicU64,
    pub(crate) properties: AtomicU64,
}

#[derive(Default)]
pub struct SpaceState {
    caches: Slots,
    live: Slots,
    counters: ChangeCounters,
    generation: AtomicU64,
    shared: Arc<SharedState>,
}

impl SpaceState {
    pub fn new(shared: Arc<SharedState>) -> Self {
        Self { shared, ..Self::default() }
    }

    pub(crate) fn cache<T: Default + Send + Sync + 'static>(&self) -> Arc<T> {
        slot(&self.caches)
    }

    pub(crate) fn live<T: Default + Send + Sync + 'static>(&self) -> Arc<T> {
        slot(&self.live)
    }

    pub(crate) fn shared(&self) -> &SharedState {
        &self.shared
    }

    pub(crate) fn counters(&self) -> &ChangeCounters {
        &self.counters
    }

    pub(crate) fn generation(&self) -> u64 {
        self.generation.load(Ordering::SeqCst)
    }

    pub fn invalidate_caches(&self) {
        self.generation.fetch_add(1, Ordering::SeqCst);
        self.caches.lock().expect("state poisoned").clear();
    }

    pub fn clear(&self) {
        self.invalidate_caches();
        let live = std::mem::take(&mut *self.live.lock().expect("state poisoned"));
        drop(live);
    }
}

pub struct SharedState {
    slots: Slots,
    clock: RwLock<Arc<dyn Clock>>,
    deps: SpaceDeps,
}

impl Default for SharedState {
    fn default() -> Self {
        Self::new(SpaceDeps::default())
    }
}

impl SharedState {
    pub fn new(deps: SpaceDeps) -> Self {
        Self { slots: Slots::default(), clock: RwLock::new(Arc::new(SystemClock)), deps }
    }

    pub(crate) fn deps(&self) -> &SpaceDeps {
        &self.deps
    }

    pub(crate) fn clock(&self) -> Arc<dyn Clock> {
        self.clock.read().expect("clock poisoned").clone()
    }

    pub(crate) fn set_clock(&self, clock: Arc<dyn Clock>) {
        *self.clock.write().expect("clock poisoned") = clock;
    }

    pub(crate) fn get<T: Default + Send + Sync + 'static>(&self) -> Arc<T> {
        slot(&self.slots)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Default)]
    struct Counter(Mutex<u32>);

    #[test]
    fn slots_are_per_type_and_survive_until_dropped() {
        let state = SpaceState::default();
        *state.cache::<Counter>().0.lock().unwrap() += 1;
        assert_eq!(*state.cache::<Counter>().0.lock().unwrap(), 1);
        assert_eq!(*state.live::<Counter>().0.lock().unwrap(), 0);
        *state.live::<Counter>().0.lock().unwrap() = 7;

        let generation = state.generation();
        state.invalidate_caches();
        assert_eq!(state.generation(), generation + 1);
        assert_eq!(*state.cache::<Counter>().0.lock().unwrap(), 0);
        assert_eq!(*state.live::<Counter>().0.lock().unwrap(), 7);

        state.clear();
        assert_eq!(*state.live::<Counter>().0.lock().unwrap(), 0);
    }

    #[test]
    fn shared_state_is_shared() {
        let shared = Arc::new(SharedState::default());
        let a = SpaceState::new(shared.clone());
        let b = SpaceState::new(shared);
        *a.shared().get::<Counter>().0.lock().unwrap() = 3;
        assert_eq!(*b.shared().get::<Counter>().0.lock().unwrap(), 3);
    }
}
