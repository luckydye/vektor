//! Database foundation: libsql connections, `SpaceStore`, ids, cursors,
//! change events and schema-version checks. Everything else builds on this.

pub mod changes;
pub mod conn;
pub mod cursor;
pub mod ids;
pub mod migrate;
pub mod state;
pub mod store;
pub mod value;
mod watch;

pub use changes::{CategoryAction, SpaceChange};
pub use conn::{Db, Source};
pub use ids::{create_id, IdType};
pub use state::{SharedState, SpaceState};
pub use store::{ChangeSink, NoopSink, SpaceStore};
pub use value::{and_conditions, placeholders, Condition, IntoValue, Params, Row, Value};
