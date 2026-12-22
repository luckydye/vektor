//! A private directory per run, and the few command line tools a script may use in it.

use std::collections::HashSet;
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use serde_json::{json, Value};
use tempfile::TempDir;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};

use crate::bytes::{self, MAX_PAYLOAD_BYTES};
use crate::{Error, Result};

const EXEC_TIMEOUT: Duration = Duration::from_secs(5 * 60);

/// Deleted with everything in it when dropped.
pub struct Scratch {
    root: TempDir,
}

fn normalize(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            Component::ParentDir => {
                out.pop();
            }
            Component::CurDir => {}
            other => out.push(other),
        }
    }
    out
}

impl Scratch {
    pub fn new() -> Result<Self> {
        Ok(Self { root: tempfile::Builder::new().prefix("vektor-job-").tempdir()? })
    }

    fn resolve(&self, path: Option<&Value>) -> Result<PathBuf> {
        let requested = bytes::text(path);
        if requested.is_empty() || Path::new(&requested).is_absolute() {
            return Err(Error::new(format!("scratch: \"{requested}\" must be a relative path")));
        }
        let resolved = normalize(&self.root.path().join(&requested));
        if !resolved.starts_with(self.root.path()) {
            return Err(Error::new(format!("scratch: \"{requested}\" escapes the scratch directory")));
        }
        Ok(resolved)
    }

    fn resolve_or_root(&self, path: Option<&Value>) -> Result<PathBuf> {
        if bytes::text(path).is_empty() {
            return Ok(self.root.path().to_path_buf());
        }
        self.resolve(path)
    }

    /// `None` when the name is not one of the scratch functions.
    pub async fn call(&self, tools: &HashSet<String>, name: &str, args: &[Value]) -> Option<Result<Value>> {
        let path = args.first();
        Some(match name {
            "scratchRead" => self.read(path).await.map(|data| bytes::wrap(&data)),
            "scratchReadText" => {
                self.read(path).await.map(|data| json!(String::from_utf8_lossy(&data)))
            }
            "scratchWrite" => self.write(path, args.get(1)).await,
            "scratchList" => self.list(path).await,
            "scratchRemove" => self.remove(path).await,
            "scratchMkdir" => self.mkdir(path).await,
            "exec" => self.exec(tools, args).await,
            _ => return None,
        })
    }

    async fn read(&self, path: Option<&Value>) -> Result<Vec<u8>> {
        let file = self.resolve(path)?;
        let size = tokio::fs::metadata(&file).await?.len() as usize;
        bytes::check_size(size, &format!("scratch file {}", bytes::text(path)))?;
        Ok(tokio::fs::read(file).await?)
    }

    async fn write(&self, path: Option<&Value>, content: Option<&Value>) -> Result<Value> {
        let file = self.resolve(path)?;
        let data = bytes::unwrap(content)?;
        bytes::check_size(data.len(), &format!("scratch write to {}", bytes::text(path)))?;
        if let Some(parent) = file.parent() {
            tokio::fs::create_dir_all(parent).await?;
        }
        tokio::fs::write(file, data).await?;
        Ok(Value::Null)
    }

    async fn list(&self, dir: Option<&Value>) -> Result<Value> {
        let mut entries = tokio::fs::read_dir(self.resolve_or_root(dir)?).await?;
        let mut listed = Vec::new();
        while let Some(entry) = entries.next_entry().await? {
            listed.push(json!({
                "name": entry.file_name().to_string_lossy(),
                "directory": entry.file_type().await?.is_dir(),
            }));
        }
        Ok(Value::Array(listed))
    }

    async fn remove(&self, path: Option<&Value>) -> Result<Value> {
        let target = self.resolve(path)?;
        let removed = match tokio::fs::symlink_metadata(&target).await {
            Ok(info) if info.is_dir() => tokio::fs::remove_dir_all(target).await,
            Ok(_) => tokio::fs::remove_file(target).await,
            Err(error) => Err(error),
        };
        match removed {
            Err(error) if error.kind() != std::io::ErrorKind::NotFound => Err(error.into()),
            _ => Ok(Value::Null),
        }
    }

    async fn mkdir(&self, path: Option<&Value>) -> Result<Value> {
        tokio::fs::create_dir_all(self.resolve(path)?).await?;
        Ok(Value::Null)
    }

    fn check_argument(&self, cwd: &Path, arg: &str) -> Result<()> {
        let flag = arg.starts_with('-').then(|| arg.split_once('=')).flatten();
        let candidates: Vec<&str> = match flag {
            Some((_, value)) => value.split(':').collect(),
            None => vec![arg.strip_prefix('@').unwrap_or(arg)],
        };
        for candidate in candidates.into_iter().filter(|candidate| !candidate.is_empty()) {
            if candidate.contains('/') && url::Url::parse(candidate).is_ok() {
                return Err(Error::new(format!("exec: argument \"{arg}\" names a URL, not a scratch path")));
            }
            let resolved = normalize(&cwd.join(candidate));
            if Path::new(candidate).is_absolute() || !resolved.starts_with(self.root.path()) {
                return Err(Error::new(format!(
                    "exec: argument \"{arg}\" points outside the scratch directory"
                )));
            }
        }
        Ok(())
    }

    async fn exec(&self, tools: &HashSet<String>, args: &[Value]) -> Result<Value> {
        let command = bytes::text(args.first());
        if !tools.contains(&command) {
            return Err(Error::new(format!("exec: \"{command}\" is not an allowed tool")));
        }
        let arguments: Vec<String> = args
            .get(1)
            .and_then(Value::as_array)
            .map(|list| list.iter().map(|arg| bytes::text(Some(arg))).collect())
            .unwrap_or_default();
        let options = args.get(2);
        let cwd = self.resolve_or_root(options.and_then(|options| options.get("cwd")))?;
        for argument in &arguments {
            self.check_argument(&cwd, argument)?;
        }
        let stdin = match options.and_then(|options| options.get("stdin")) {
            None | Some(Value::Null) => None,
            input => Some(bytes::unwrap(input)?),
        };

        let failed = |reason: String| Error::new(format!("{command} failed: {reason}"));
        let mut child = tokio::process::Command::new(&command)
            .args(&arguments)
            .current_dir(&cwd)
            .env_clear()
            .env("PATH", std::env::var_os("PATH").unwrap_or_default())
            .env("HOME", &cwd)
            .env("LANG", "C.UTF-8")
            .stdin(if stdin.is_some() { Stdio::piped() } else { Stdio::null() })
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .map_err(|error| failed(error.to_string()))?;

        let (input, output, errors) = (child.stdin.take(), child.stdout.take(), child.stderr.take());
        let feed = async {
            if let (Some(mut pipe), Some(data)) = (input, stdin) {
                // A tool may stop reading early; its exit status says whether that was a failure.
                let _ = pipe.write_all(&data).await;
            }
        };
        let run = async {
            let (_, stdout, stderr) = tokio::join!(feed, drain(output), drain(errors));
            Ok::<_, Error>((stdout?, stderr?, child.wait().await?))
        };
        let (stdout, stderr, status) = tokio::time::timeout(EXEC_TIMEOUT, run)
            .await
            .map_err(|_| failed(format!("timed out after {}s", EXEC_TIMEOUT.as_secs())))?
            .map_err(|error| failed(error.0))?;
        let stderr = String::from_utf8_lossy(&stderr);
        if !status.success() {
            return Err(failed(if stderr.is_empty() { status.to_string() } else { stderr.into_owned() }));
        }
        Ok(json!({ "stdout": bytes::wrap(&stdout), "stderr": stderr }))
    }
}

async fn drain(pipe: Option<impl AsyncRead + Unpin>) -> Result<Vec<u8>> {
    let mut data = Vec::new();
    if let Some(pipe) = pipe {
        pipe.take(MAX_PAYLOAD_BYTES as u64 + 1).read_to_end(&mut data).await?;
    }
    bytes::check_size(data.len(), "output")?;
    Ok(data)
}
