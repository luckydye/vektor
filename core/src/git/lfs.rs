use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use bytes::Bytes;
use futures::StreamExt;
use sha2::{Digest, Sha256};

use super::state::repo_prefix;
use super::GitRepos;
use crate::blob::ByteStream;
use crate::digest::sha256_hex;
use crate::{Error, Result};

const POINTER_VERSION: &str = "version https://git-lfs.github.com/spec/v1";

pub(crate) const MAX_POINTER_BYTES: usize = 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct LfsPointer {
    pub(crate) oid: String,
    pub(crate) size: u64,
}

pub struct LfsObject {
    pub size: u64,
    pub body: ByteStream,
}

fn is_oid(oid: &str) -> bool {
    oid.len() == 64 && oid.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn object_path(document_id: &str, oid: &str) -> Result<String> {
    if !is_oid(oid) {
        return Err(Error::invalid(format!("\"{oid}\" is not an LFS object id")));
    }
    Ok(format!("{}/lfs/{}/{oid}", repo_prefix(document_id), &oid[..2]))
}

impl LfsPointer {
    pub(crate) fn parse(content: &[u8]) -> Option<Self> {
        if content.len() > MAX_POINTER_BYTES {
            return None;
        }
        let text = std::str::from_utf8(content).ok()?;
        if text.lines().next()?.trim() != POINTER_VERSION {
            return None;
        }
        let field = |prefix: &str| text.lines().find_map(|line| line.strip_prefix(prefix));
        let oid = field("oid sha256:")?.trim();
        let size = field("size ")?.trim().parse().ok()?;
        is_oid(oid).then(|| Self { oid: oid.to_owned(), size })
    }

    pub(crate) fn text(&self) -> String {
        format!("{POINTER_VERSION}\noid sha256:{}\nsize {}\n", self.oid, self.size)
    }
}

impl GitRepos {
    pub(crate) async fn store_lfs(
        &self,
        space_id: &str,
        document_id: &str,
        content: Vec<u8>,
    ) -> Result<LfsPointer> {
        let pointer = LfsPointer { oid: sha256_hex(&content), size: content.len() as u64 };
        let key = object_path(document_id, &pointer.oid)?;
        self.blobs.put(space_id, &key, Bytes::from(content)).await?;
        Ok(pointer)
    }

    pub async fn lfs_size(&self, space_id: &str, document_id: &str, oid: &str) -> Result<Option<u64>> {
        let key = object_path(document_id, oid)?;
        Ok(self.blobs.stat(space_id, &key).await?.map(|stat| stat.size))
    }

    pub async fn lfs_get(
        &self,
        space_id: &str,
        document_id: &str,
        oid: &str,
    ) -> Result<Option<LfsObject>> {
        let Some(size) = self.lfs_size(space_id, document_id, oid).await? else { return Ok(None) };
        let key = object_path(document_id, oid)?;
        let body = self.blobs.read_stream(space_id, &key, None).await?;
        Ok(body.map(|body| LfsObject { size, body }))
    }

    /// Stores an object, refusing content that does not hash to `oid`.
    pub async fn lfs_put(
        &self,
        space_id: &str,
        document_id: &str,
        oid: &str,
        body: ByteStream,
    ) -> Result<()> {
        let key = object_path(document_id, oid)?;
        let mismatched = Arc::new(AtomicBool::new(false));
        let (expected, flag) = (oid.to_owned(), mismatched.clone());
        let verified = futures::stream::unfold(
            Some((body, Sha256::new(), expected, flag)),
            |state| async move {
                let (mut body, mut hasher, expected, flag) = state?;
                match body.next().await {
                    Some(Ok(chunk)) => {
                        hasher.update(&chunk);
                        Some((Ok(chunk), Some((body, hasher, expected, flag))))
                    }
                    Some(Err(error)) => Some((Err(error), None)),
                    None => {
                        if hex::encode(hasher.finalize()) == expected {
                            return None;
                        }
                        flag.store(true, Ordering::SeqCst);
                        Some((Err(std::io::Error::other("LFS object hash mismatch")), None))
                    }
                }
            },
        );
        let stored = self.blobs.put_stream(space_id, &key, Box::pin(verified)).await;
        if mismatched.load(Ordering::SeqCst) {
            return Err(Error::invalid("Object content does not match its oid"));
        }
        stored
    }
}
