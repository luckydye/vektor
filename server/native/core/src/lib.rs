mod dispatch;
mod platform;
mod reservations;
mod space;

pub use platform::CorePlatform;
pub use space::CoreSpace;

pub(crate) fn napi_err(error: vektor_core::Error) -> napi::Error {
    napi::Error::from_reason(error.to_string())
}
