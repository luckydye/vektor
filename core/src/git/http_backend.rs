use std::path::{Path, PathBuf};
use std::process::Stdio;

use bytes::Bytes;
use futures::StreamExt;
use serde::Deserialize;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;

use super::GitRepos;
use crate::blob::ByteStream;
use crate::{Error, Result};

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceRequest {
    pub path: String,
    pub method: String,
    pub query: String,
    pub remote_user: String,
    pub content_type: Option<String>,
    pub content_length: Option<String>,
    pub content_encoding: Option<String>,
    pub protocol: Option<String>,
}

pub struct ServiceResponse {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: ByteStream,
}

const HEADER_END: &[u8] = b"\r\n\r\n";

fn parse_cgi_headers(head: &str) -> Result<(u16, Vec<(String, String)>)> {
    let mut status = 200;
    let mut headers = Vec::new();
    for (name, value) in head.split("\r\n").filter_map(|line| line.split_once(':')) {
        let (name, value) = (name.trim(), value.trim());
        if name.eq_ignore_ascii_case("status") {
            status = value
                .split(' ')
                .next()
                .and_then(|code| code.parse().ok())
                .ok_or_else(|| Error::other(format!("git-http-backend sent status \"{value}\"")))?;
        } else {
            headers.push((name.to_owned(), value.to_owned()));
        }
    }
    Ok((status, headers))
}

impl GitRepos {
    async fn backend_path(&self) -> Result<&PathBuf> {
        self.backend
            .get_or_try_init(|| async {
                let output = Command::new("git").arg("--exec-path").output().await?;
                let exec_path = String::from_utf8_lossy(&output.stdout).trim().to_owned();
                if !output.status.success() || exec_path.is_empty() {
                    return Err(Error::other("Could not locate git"));
                }
                Ok(PathBuf::from(exec_path).join("git-http-backend"))
            })
            .await
    }

    /// Answers a smart HTTP request that leaves the repository unchanged.
    pub async fn serve(
        &self,
        space_id: &str,
        document_id: &str,
        request: ServiceRequest,
        body: Option<ByteStream>,
    ) -> Result<ServiceResponse> {
        let checkout = self.open(space_id, document_id).await?;
        self.run_backend(&checkout.dir, request, body).await
    }

    pub(crate) async fn run_backend(
        &self,
        dir: &Path,
        request: ServiceRequest,
        body: Option<ByteStream>,
    ) -> Result<ServiceResponse> {
        if request.path.is_empty()
            || request.path.starts_with('/')
            || request.path.contains('\\')
            || request.path.contains("//")
            || request.path.split('/').any(|part| part.is_empty() || part == "." || part == "..")
        {
            return Err(Error::invalid("Invalid git HTTP path"));
        }
        let (Some(root), Some(name)) = (dir.parent(), dir.file_name()) else {
            return Err(Error::other("a repository lives inside its space directory"));
        };
        let mut command = Command::new(self.backend_path().await?);
        command
            .env_clear()
            .env("PATH", std::env::var_os("PATH").ok_or_else(|| Error::other("PATH is not set"))?)
            .env("GIT_PROJECT_ROOT", root)
            .env("GIT_HTTP_EXPORT_ALL", "1")
            .env("PATH_INFO", format!("/{}/{}", name.to_string_lossy(), request.path))
            .env("REQUEST_METHOD", &request.method)
            .env("QUERY_STRING", &request.query)
            .env("REMOTE_USER", &request.remote_user)
            // Maintenance after a push detaches, and would change the repository once its lock is released.
            .env("GIT_CONFIG_COUNT", "1")
            .env("GIT_CONFIG_KEY_0", "receive.autogc")
            .env("GIT_CONFIG_VALUE_0", "false");
        for (key, value) in [
            ("CONTENT_TYPE", &request.content_type),
            ("CONTENT_LENGTH", &request.content_length),
            ("HTTP_CONTENT_ENCODING", &request.content_encoding),
            ("GIT_PROTOCOL", &request.protocol),
        ] {
            if let Some(value) = value {
                command.env(key, value);
            }
        }

        let mut child = command
            .stdin(if body.is_some() { Stdio::piped() } else { Stdio::null() })
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .kill_on_drop(true)
            .spawn()?;

        if let Some((mut stdin, mut body)) = child.stdin.take().zip(body) {
            // Either side ending early closes the pipe, and git reports the truncated request itself.
            tokio::spawn(async move {
                while let Some(Ok(chunk)) = body.next().await {
                    if stdin.write_all(&chunk).await.is_err() {
                        return;
                    }
                }
            });
        }

        let mut stdout = child.stdout.take().expect("stdout is piped");
        let mut buffered = Vec::new();
        let split = loop {
            if let Some(at) = buffered.windows(HEADER_END.len()).position(|w| w == HEADER_END) {
                break at;
            }
            if stdout.read_buf(&mut buffered).await? == 0 {
                return Err(Error::other("git-http-backend produced no CGI headers"));
            }
        };
        let rest = Bytes::from(buffered.split_off(split + HEADER_END.len()));
        let (status, headers) = parse_cgi_headers(&String::from_utf8_lossy(&buffered[..split]))?;

        // The child travels with its output: dropping the body kills it.
        let output = futures::stream::unfold(Some((stdout, child)), |state| async move {
            let (mut stdout, mut child) = state?;
            let mut chunk = Vec::with_capacity(64 * 1024);
            match stdout.read_buf(&mut chunk).await {
                Ok(0) => match child.wait().await {
                    Ok(_) => None,
                    Err(error) => Some((Err(error), None)),
                },
                Ok(_) => Some((Ok(Bytes::from(chunk)), Some((stdout, child)))),
                Err(error) => Some((Err(error), None)),
            }
        });
        let body = futures::stream::once(async move { Ok(rest) }).chain(output);
        Ok(ServiceResponse { status, headers, body: Box::pin(body) })
    }
}
