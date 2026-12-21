use std::path::Path;

use serde::Serialize;

use super::lfs::{LfsPointer, MAX_POINTER_BYTES};
use super::run::{lookup, lookup_text};
use super::GitRepos;
use crate::blob::{bytes_stream, ByteStream};
use crate::wire::locale_compare;
use crate::{Error, Result};

const UNIT: char = '\u{1f}';

const MAX_BLOB_BYTES: u64 = 1024 * 1024;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Commit {
    pub oid: String,
    pub short_oid: String,
    pub subject: String,
    pub author: String,
    pub authored_at: String,
    pub parents: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct RepositoryOverview {
    pub empty: bool,
    pub branch: String,
    pub branches: Vec<String>,
    pub head: Option<Commit>,
}

#[derive(Debug, Clone, Serialize)]
pub struct TreeEntry {
    pub name: String,
    pub path: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub size: Option<u64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct LfsFile {
    pub oid: String,
    pub available: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct RepositoryBlob {
    /// `None` for binary, oversized and LFS files.
    pub text: Option<String>,
    pub size: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lfs: Option<LfsFile>,
}

pub struct RawFile {
    pub size: u64,
    pub body: ByteStream,
}

pub(crate) fn assert_rev(rev: &str) -> Result<()> {
    let safe = rev.len() <= 255
        && rev.starts_with(|c: char| c.is_ascii_alphanumeric())
        && rev.bytes().all(|b| b.is_ascii_alphanumeric() || b"_./-".contains(&b))
        && !rev.contains("..");
    if safe { Ok(()) } else { Err(Error::invalid("Invalid rev")) }
}

pub(crate) fn assert_path(path: &str) -> Result<()> {
    let safe = path.len() <= 1024
        && !path.starts_with(['/', '-'])
        && !path.contains("..")
        && !path.contains(|c: char| c < ' ');
    if safe { Ok(()) } else { Err(Error::invalid(format!("Invalid path: {path}"))) }
}

fn parse_commit(line: &str) -> Option<Commit> {
    let mut fields = line.split(UNIT).map(str::to_owned);
    Some(Commit {
        oid: fields.next()?,
        short_oid: fields.next()?,
        subject: fields.next()?,
        author: fields.next()?,
        authored_at: fields.next()?,
        parents: fields.next()?.split_whitespace().map(str::to_owned).collect(),
    })
}

fn parse_tree_entry(line: &str) -> Option<TreeEntry> {
    let mut fields = line.split(UNIT);
    let (kind, size, path) = (fields.next()?, fields.next()?, fields.next()?);
    if kind != "blob" && kind != "tree" {
        return None;
    }
    Some(TreeEntry {
        name: path.rsplit('/').next().unwrap_or(path).to_owned(),
        path: path.to_owned(),
        kind: kind.to_owned(),
        size: size.trim().parse().ok(),
    })
}

async fn read_log(dir: &Path, rev: &str, limit: u32) -> Result<Vec<Commit>> {
    let count = format!("--max-count={limit}");
    let format = format!("--format=%H{UNIT}%h{UNIT}%s{UNIT}%an{UNIT}%aI{UNIT}%P");
    let output = lookup_text(dir, &["log", &count, &format, rev, "--"]).await?;
    Ok(output.map_or_else(Vec::new, |text| text.split('\n').filter_map(parse_commit).collect()))
}

impl GitRepos {
    pub async fn log(
        &self,
        space_id: &str,
        document_id: &str,
        rev: &str,
        limit: u32,
    ) -> Result<Vec<Commit>> {
        assert_rev(rev)?;
        read_log(&self.open(space_id, document_id).await?.dir, rev, limit).await
    }

    pub async fn overview(&self, space_id: &str, document_id: &str) -> Result<RepositoryOverview> {
        let checkout = self.open(space_id, document_id).await?;
        let state = checkout.loaded.state;
        let branches: Vec<String> = state
            .refs
            .keys()
            .filter_map(|name| name.strip_prefix("refs/heads/"))
            .map(str::to_owned)
            .collect();
        let branch = match branches.first() {
            Some(first) if !branches.contains(&state.default_branch) => first.clone(),
            _ => state.default_branch,
        };
        let head = if branches.is_empty() {
            None
        } else {
            read_log(&checkout.dir, &branch, 1).await?.into_iter().next()
        };
        Ok(RepositoryOverview { empty: branches.is_empty(), branch, branches, head })
    }

    pub async fn tree(
        &self,
        space_id: &str,
        document_id: &str,
        rev: &str,
        path: &str,
    ) -> Result<Option<Vec<TreeEntry>>> {
        assert_rev(rev)?;
        assert_path(path)?;
        let dir = self.open(space_id, document_id).await?.dir;
        let format = format!("--format=%(objecttype){UNIT}%(objectsize){UNIT}%(path)");
        let folder = format!("{}/", path.trim_end_matches('/'));
        let mut args: Vec<&str> = vec!["ls-tree", &format, rev, "--"];
        if !path.is_empty() {
            args.push(&folder);
        }
        let Some(output) = lookup_text(&dir, &args).await? else { return Ok(None) };
        let mut entries: Vec<TreeEntry> = output.split('\n').filter_map(parse_tree_entry).collect();
        entries.sort_by(|a, b| {
            b.kind.cmp(&a.kind).then_with(|| locale_compare(&a.name, &b.name))
        });
        Ok(Some(entries))
    }

    pub async fn blob(
        &self,
        space_id: &str,
        document_id: &str,
        rev: &str,
        path: &str,
    ) -> Result<Option<RepositoryBlob>> {
        assert_rev(rev)?;
        assert_path(path)?;
        let dir = self.open(space_id, document_id).await?.dir;
        let object = format!("{rev}:{path}");
        let Some(reported) = lookup_text(&dir, &["cat-file", "-s", &object]).await? else {
            return Ok(None);
        };
        let size: u64 = reported
            .trim()
            .parse()
            .map_err(|_| Error::other(format!("git reported size \"{}\"", reported.trim())))?;
        if size > MAX_BLOB_BYTES {
            return Ok(Some(RepositoryBlob { text: None, size, lfs: None }));
        }
        let Some(content) = lookup(&dir, &["cat-file", "blob", &object]).await? else {
            return Ok(None);
        };
        if let Some(pointer) = LfsPointer::parse(&content) {
            let available = self.lfs_size(space_id, document_id, &pointer.oid).await?.is_some();
            return Ok(Some(RepositoryBlob {
                text: None,
                size: pointer.size,
                lfs: Some(LfsFile { oid: pointer.oid, available }),
            }));
        }
        let text = (!content.contains(&0)).then(|| String::from_utf8_lossy(&content).into_owned());
        Ok(Some(RepositoryBlob { text, size, lfs: None }))
    }

    /// A file's bytes, following an LFS pointer to the object it stands for.
    pub async fn raw(
        &self,
        space_id: &str,
        document_id: &str,
        rev: &str,
        path: &str,
    ) -> Result<Option<RawFile>> {
        assert_rev(rev)?;
        assert_path(path)?;
        let dir = self.open(space_id, document_id).await?.dir;
        let object = format!("{rev}:{path}");
        let Some(content) = lookup(&dir, &["cat-file", "blob", &object]).await? else {
            return Ok(None);
        };
        if content.len() <= MAX_POINTER_BYTES {
            if let Some(pointer) = LfsPointer::parse(&content) {
                let stored = self.lfs_get(space_id, document_id, &pointer.oid).await?;
                return Ok(stored.map(|object| RawFile { size: object.size, body: object.body }));
            }
        }
        Ok(Some(RawFile { size: content.len() as u64, body: bytes_stream(content) }))
    }

    pub async fn resolve_commit(
        &self,
        space_id: &str,
        document_id: &str,
        rev: &str,
    ) -> Result<Option<String>> {
        assert_rev(rev)?;
        let dir = self.open(space_id, document_id).await?.dir;
        let commit = format!("{rev}^{{commit}}");
        let output = lookup_text(&dir, &["rev-parse", "--verify", "--quiet", &commit]).await?;
        Ok(output.map(|oid| oid.trim().to_owned()))
    }
}
