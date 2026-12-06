//! In-memory state that belongs to one space, and state one platform shares
//! across its spaces. Ports of the TS module-level maps keyed by space id.
//!
//! Every [`SpaceStore`](super::SpaceStore) of a space holds the same
//! [`SpaceState`]: clones and transaction-scoped stores share it, and
//! [`Platform`](crate::platform::state::Platform) hands the same one to every
//! store it opens for the space for as long as any of them is alive, evicted or
//! not. A store opened on its own gets a fresh one.
//!
//! Each module keeps its state type private and reaches it by type:
//! `s.state().cache::<TreeCache>()`. Two kinds:
//! - **caches**, derived from the database and safe to drop at any time:
//!   [`SpaceState::invalidate_caches`] drops them all, for when something other
//!   than this process wrote to the space;
//! - **live** state that is not in the database: canvas working sets, the
//!   active runs registry, maintenance timestamps.
//!
//! The change counters that cached reads compare against are plain atomic
//! fields, not slots, so reading them takes no lock.
//!
//! Open canvas working sets hold a store, so they keep their space's state alive
//! until dropped (the TS `pinSpaceDb`).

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

/// The space's in-memory write counters, read on every cached read, so they
/// are plain atomics rather than a slot. They only grow, or a cache stamped
/// with an old value could match again.
#[derive(Default)]
pub(crate) struct ChangeCounters {
    /// Document rows changed in a way the tree walk reads.
    pub(crate) tree: AtomicU64,
    /// Stored property rows written.
    pub(crate) properties: AtomicU64,
}

/// What one space keeps in memory.
#[derive(Default)]
pub struct SpaceState {
    caches: Slots,
    live: Slots,
    counters: ChangeCounters,
    /// Bumped by [`SpaceState::invalidate_caches`], so a cache filled from a read
    /// that started before the drop can tell it is stale.
    generation: AtomicU64,
    shared: Arc<SharedState>,
}

impl SpaceState {
    pub fn new(shared: Arc<SharedState>) -> Self {
        Self { shared, ..Self::default() }
    }

    /// A cache of type `T`, created empty on first use.
    pub(crate) fn cache<T: Default + Send + Sync + 'static>(&self) -> Arc<T> {
        slot(&self.caches)
    }

    /// Live state of type `T`, created on first use.
    pub(crate) fn live<T: Default + Send + Sync + 'static>(&self) -> Arc<T> {
        slot(&self.live)
    }

    /// What the platform shares across its spaces.
    pub(crate) fn shared(&self) -> &SharedState {
        &self.shared
    }

    pub(crate) fn counters(&self) -> &ChangeCounters {
        &self.counters
    }

    /// The current cache generation; see [`SpaceState::invalidate_caches`].
    pub(crate) fn generation(&self) -> u64 {
        self.generation.load(Ordering::SeqCst)
    }

    /// Drop every cache of the space. Live state stays. This only drops: to
    /// also tell the consumer, use `SpaceStore::invalidate` or
    /// `Platform::invalidate`, which send [`SpaceChange::Reloaded`](super::SpaceChange::Reloaded).
    pub fn invalidate_caches(&self) {
        self.generation.fetch_add(1, Ordering::SeqCst);
        self.caches.lock().expect("state poisoned").clear();
    }

    /// Drop everything, live state included: open canvas working sets (which
    /// releases the stores they hold) and the runs registry. For a space being
    /// closed or purged.
    pub fn clear(&self) {
        self.invalidate_caches();
        // Take the slots out before dropping them: a value's `Drop` may reach
        // back into this state.
        let live = std::mem::take(&mut *self.live.lock().expect("state poisoned"));
        drop(live);
    }
}

/// What one platform shares across its spaces: caches bounded across all of
/// them, per-process identities, and the consumer's services.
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

    /// The consumer's services; see [SpaceDeps].
    pub(crate) fn deps(&self) -> &SpaceDeps {
        &self.deps
    }

    /// The platform's clock.
    pub(crate) fn clock(&self) -> Arc<dyn Clock> {
        self.clock.read().expect("clock poisoned").clone()
    }

    /// Replace the platform's clock (tests).
    pub(crate) fn set_clock(&self, clock: Arc<dyn Clock>) {
        *self.clock.write().expect("clock poisoned") = clock;
    }

    /// Shared state of type `T`, created on first use.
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
        // The same type as live state is a different slot.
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
