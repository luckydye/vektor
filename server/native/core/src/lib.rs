//! N-API bindings for the vektor Rust data layer.
//!
//! The JS side owns the global (auth) database and HTTP. This addon owns space
//! databases, blobs and after-commit changes. A batch crosses as one call:
//! `CoreSpace.invoke(method, json)` with `{ args }`, returning JSON.

mod dispatch;
mod platform;
mod reservations;
mod space;

pub use platform::CorePlatform;
pub use space::CoreSpace;

pub(crate) fn napi_err(error: vektor_core::Error) -> napi::Error {
    napi::Error::from_reason(error.to_string())
}
