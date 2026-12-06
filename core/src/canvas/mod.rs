//! Canvases: the object-store base format (`base`), the working set that edits
//! and reads go through (`store`), and the snapshot JSON view (`snapshot`).

pub mod base;
pub mod snapshot;
pub mod store;