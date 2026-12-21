use std::collections::BTreeSet;
use std::path::Path;

use serde::{Deserialize, Serialize};

use super::browse::{assert_path, assert_rev};
use super::publish::read_refs;
use super::run::git;
use super::GitRepos;
use crate::time::now_secs;
use crate::{Error, Result};

const ATTRIBUTES: &str = ".gitattributes";

const BINARY_SNIFF_BYTES: usize = 8000;

#[derive(Debug, Clone, Deserialize)]
pub struct CommitAuthor {
    pub name: String,
    pub email: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct CommitRequest {
    pub branch: String,
    /// The commit the branch must be at.
    pub parent: Option<String>,
    pub message: String,
    pub author: CommitAuthor,
    /// Start from an empty tree instead of the parent's.
    #[serde(default)]
    pub replace: bool,
}

#[derive(Debug, Clone)]
pub struct CommitFile {
    pub path: String,
    /// `None` deletes the file.
    pub content: Option<Vec<u8>>,
}

#[derive(Debug, Clone, Serialize)]
pub struct CommitResult {
    pub commit: String,
    pub branch: String,
    pub parent: Option<String>,
}

fn validate(request: &CommitRequest, files: &[CommitFile]) -> Result<()> {
    assert_rev(&request.branch).map_err(|_| Error::invalid("Invalid branch"))?;
    let is_commit_id = |id: &String| {
        id.len() == 40 && id.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    };
    if !request.parent.iter().all(is_commit_id) {
        return Err(Error::invalid("parent must be a full commit id"));
    }
    if request.message.trim().is_empty() {
        return Err(Error::invalid("A commit needs a message"));
    }
    if files.is_empty() && !request.replace {
        return Err(Error::invalid("A commit needs at least one file"));
    }
    for (label, value) in [("name", &request.author.name), ("email", &request.author.email)] {
        if value.is_empty() || value.contains(['<', '>', '\n', '\r', '\0']) {
            return Err(Error::invalid(format!("Invalid author {label}")));
        }
    }
    for file in files {
        assert_path(&file.path)?;
        if file.path.is_empty() || file.path.starts_with('"') {
            return Err(Error::invalid(format!("Invalid path: {}", file.path)));
        }
    }
    Ok(())
}

fn push_data(stream: &mut Vec<u8>, bytes: &[u8]) {
    stream.extend_from_slice(format!("data {}\n", bytes.len()).as_bytes());
    stream.extend_from_slice(bytes);
    stream.push(b'\n');
}

fn import_stream(
    reference: &str,
    parent: Option<&str>,
    request: &CommitRequest,
    files: &[CommitFile],
) -> Vec<u8> {
    let CommitAuthor { name, email } = &request.author;
    let mut stream =
        format!("commit {reference}\ncommitter {name} <{email}> {} +0000\n", now_secs()).into_bytes();
    push_data(&mut stream, request.message.as_bytes());
    if let Some(parent) = parent {
        stream.extend_from_slice(format!("from {parent}\n").as_bytes());
    }
    if request.replace {
        stream.extend_from_slice(b"deleteall\n");
    }
    for file in files {
        match &file.content {
            Some(content) => {
                stream.extend_from_slice(format!("M 100644 inline {}\n", file.path).as_bytes());
                push_data(&mut stream, content);
            }
            None => stream.extend_from_slice(format!("D {}\n", file.path).as_bytes()),
        }
    }
    stream.push(b'\n');
    stream
}

fn is_binary(content: &[u8]) -> bool {
    content.iter().take(BINARY_SNIFF_BYTES).any(|byte| *byte == 0)
}

fn lfs_attribute_line(path: &str) -> String {
    let name = path.rsplit('/').next().unwrap_or(path);
    let pattern = match name.rsplit_once('.') {
        Some((stem, extension)) if !stem.is_empty() => format!("*.{extension}"),
        _ => path.replace(char::is_whitespace, "[[:space:]]"),
    };
    format!("{pattern} filter=lfs diff=lfs merge=lfs -text")
}

async fn current_attributes(
    dir: &Path,
    parent: Option<&str>,
    request: &CommitRequest,
    files: &[CommitFile],
) -> Result<String> {
    if let Some(given) = files.iter().find(|file| file.path == ATTRIBUTES) {
        let content = given.content.as_deref().unwrap_or_default();
        return Ok(String::from_utf8_lossy(content).into_owned());
    }
    let Some(parent) = parent.filter(|_| !request.replace) else { return Ok(String::new()) };
    let listed = git(dir, &["ls-tree", "--name-only", parent, "--", ATTRIBUTES], None).await?;
    if listed.trim().is_empty() {
        return Ok(String::new());
    }
    git(dir, &["cat-file", "blob", &format!("{parent}:{ATTRIBUTES}")], None).await
}

impl GitRepos {
    /// Commits files onto a branch and publishes it. Binary files are stored through LFS.
    pub async fn commit(
        &self,
        space_id: &str,
        document_id: &str,
        request: &CommitRequest,
        files: Vec<CommitFile>,
    ) -> Result<CommitResult> {
        validate(request, &files)?;

        let lock = self.lock_for(space_id, document_id);
        let _guard = lock.lock().await;
        let checkout = self.refresh(space_id, document_id).await?;
        let dir = &checkout.dir;

        let reference = format!("refs/heads/{}", request.branch);
        let before = read_refs(dir).await?;
        let parent = before.get(&reference).cloned();
        if request.parent.is_some() && request.parent != parent {
            return Err(Error::Conflict(format!(
                "{} is at {}, not {}",
                request.branch,
                parent.as_deref().unwrap_or("nothing"),
                request.parent.as_deref().unwrap_or_default(),
            )));
        }

        let files = self
            .move_binaries_to_lfs(space_id, document_id, dir, parent.as_deref(), request, files)
            .await?;
        let stream = import_stream(&reference, parent.as_deref(), request, &files);

        let outcome = async {
            let import = ["-c", "fastimport.unpackLimit=0", "fast-import", "--quiet"];
            git(dir, &import, Some(&stream)).await?;
            let commit = git(dir, &["rev-parse", &reference], None).await?.trim().to_owned();
            if !self.publish(space_id, document_id, &checkout, &before).await? {
                return Err(Error::Conflict(format!(
                    "{} was moved by another writer",
                    request.branch
                )));
            }
            Ok(CommitResult { commit, branch: request.branch.clone(), parent })
        }
        .await;
        self.settle(space_id, document_id, outcome, |_| true).await
    }

    async fn move_binaries_to_lfs(
        &self,
        space_id: &str,
        document_id: &str,
        dir: &Path,
        parent: Option<&str>,
        request: &CommitRequest,
        files: Vec<CommitFile>,
    ) -> Result<Vec<CommitFile>> {
        let is_lfs = |file: &CommitFile| {
            file.path != ATTRIBUTES && file.content.as_deref().is_some_and(is_binary)
        };
        let lines: BTreeSet<String> =
            files.iter().filter(|file| is_lfs(file)).map(|file| lfs_attribute_line(&file.path)).collect();
        if lines.is_empty() {
            return Ok(files);
        }

        let mut attributes = current_attributes(dir, parent, request, &files).await?;
        let missing: Vec<String> = lines
            .into_iter()
            .filter(|line| !attributes.lines().any(|existing| existing.trim() == line))
            .collect();

        let mut moved = Vec::with_capacity(files.len() + 1);
        for file in files {
            if file.path == ATTRIBUTES && !missing.is_empty() {
                continue;
            }
            if !is_lfs(&file) {
                moved.push(file);
                continue;
            }
            let content = file.content.unwrap_or_default();
            let pointer = self.store_lfs(space_id, document_id, content).await?;
            moved.push(CommitFile { path: file.path, content: Some(pointer.text().into_bytes()) });
        }

        if !missing.is_empty() {
            if !attributes.is_empty() && !attributes.ends_with('\n') {
                attributes.push('\n');
            }
            attributes.push_str(&missing.join("\n"));
            attributes.push('\n');
            moved.push(CommitFile {
                path: ATTRIBUTES.to_owned(),
                content: Some(attributes.into_bytes()),
            });
        }
        Ok(moved)
    }
}
