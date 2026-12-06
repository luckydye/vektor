//! The platform: config, where space databases live (`locator`), the cache of
//! open spaces (`state`), the space lifecycle, background work, S3 and the job cache.

pub mod config;
pub mod deps;
pub mod job_cache_store;
pub mod locator;
pub mod s3_blob_store;
pub mod space_work;
pub mod spaces;
pub mod state;