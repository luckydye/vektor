use napi::bindgen_prelude::*;
use napi_derive::napi;

use vektor_core::blob::collect_stream;
use vektor_core::git::{Commit, CommitAuthor, CommitFile, CommitRequest, ServiceRequest};

use crate::body::{body_from, BodySource, CoreBody, CoreResponseHead};
use crate::napi_err;
use crate::platform::CorePlatform;

fn service_request(raw: &str) -> Result<ServiceRequest> {
    serde_json::from_str(raw)
        .map_err(|error| Error::from_reason(format!("invalid git request: {error}")))
}

#[napi(object)]
pub struct CoreCommit {
    pub oid: String,
    pub short_oid: String,
    pub subject: String,
    pub author: String,
    pub authored_at: String,
    pub parents: Vec<String>,
}

impl From<Commit> for CoreCommit {
    fn from(commit: Commit) -> Self {
        Self {
            oid: commit.oid,
            short_oid: commit.short_oid,
            subject: commit.subject,
            author: commit.author,
            authored_at: commit.authored_at,
            parents: commit.parents,
        }
    }
}

#[napi(object, use_nullable = true)]
pub struct CoreGitOverview {
    pub empty: bool,
    pub branch: String,
    pub branches: Vec<String>,
    pub head: Option<CoreCommit>,
}

#[napi(object, use_nullable = true)]
pub struct CoreTreeEntry {
    pub name: String,
    pub path: String,
    #[napi(js_name = "type", ts_type = "'blob' | 'tree'")]
    pub kind: String,
    pub size: Option<f64>,
}

#[napi(object)]
pub struct CoreLfsFile {
    pub oid: String,
    pub available: bool,
}

#[napi(object, use_nullable = true)]
pub struct CoreGitBlob {
    /// Null for binary, oversized and LFS files.
    pub text: Option<String>,
    pub size: f64,
    pub lfs: Option<CoreLfsFile>,
}

#[napi(object)]
pub struct CoreCommitAuthor {
    pub name: String,
    pub email: String,
}

#[napi(object)]
pub struct CoreCommitRequest {
    pub branch: String,
    /// The commit the branch must be at.
    pub parent: Option<String>,
    pub message: String,
    pub author: CoreCommitAuthor,
    /// Start from an empty tree instead of the parent's.
    pub replace: Option<bool>,
}

#[napi(object, use_nullable = true)]
pub struct CoreCommitResult {
    pub commit: String,
    pub branch: String,
    pub parent: Option<String>,
}

#[napi(object)]
pub struct CoreCommitFile {
    pub path: String,
    /// Absent to delete the file.
    pub content: Option<Buffer>,
}

#[napi(object)]
pub struct CoreGitReceived {
    pub status: u32,
    #[napi(ts_type = "Array<[string, string]>")]
    pub headers: Vec<Vec<String>>,
    pub body: Buffer,
    /// False when another push moved the same refs first.
    pub published: bool,
}

fn header_pairs(headers: Vec<(String, String)>) -> Vec<Vec<String>> {
    headers.into_iter().map(|(name, value)| vec![name, value]).collect()
}

#[napi]
impl CorePlatform {
    #[napi]
    pub async fn git_overview(
        &self,
        space_id: String,
        document_id: String,
    ) -> Result<CoreGitOverview> {
        let overview = self.inner.git.overview(&space_id, &document_id).await.map_err(napi_err)?;
        Ok(CoreGitOverview {
            empty: overview.empty,
            branch: overview.branch,
            branches: overview.branches,
            head: overview.head.map(CoreCommit::from),
        })
    }

    #[napi]
    pub async fn git_log(
        &self,
        space_id: String,
        document_id: String,
        rev: String,
        limit: u32,
    ) -> Result<Vec<CoreCommit>> {
        let log =
            self.inner.git.log(&space_id, &document_id, &rev, limit).await.map_err(napi_err)?;
        Ok(log.into_iter().map(CoreCommit::from).collect())
    }

    #[napi]
    pub async fn git_tree(
        &self,
        space_id: String,
        document_id: String,
        rev: String,
        path: String,
    ) -> Result<Option<Vec<CoreTreeEntry>>> {
        let tree =
            self.inner.git.tree(&space_id, &document_id, &rev, &path).await.map_err(napi_err)?;
        Ok(tree.map(|entries| {
            entries
                .into_iter()
                .map(|entry| CoreTreeEntry {
                    name: entry.name,
                    path: entry.path,
                    kind: entry.kind,
                    size: entry.size.map(|size| size as f64),
                })
                .collect()
        }))
    }

    #[napi]
    pub async fn git_blob(
        &self,
        space_id: String,
        document_id: String,
        rev: String,
        path: String,
    ) -> Result<Option<CoreGitBlob>> {
        let blob =
            self.inner.git.blob(&space_id, &document_id, &rev, &path).await.map_err(napi_err)?;
        Ok(blob.map(|blob| CoreGitBlob {
            text: blob.text,
            size: blob.size as f64,
            lfs: blob.lfs.map(|lfs| CoreLfsFile { oid: lfs.oid, available: lfs.available }),
        }))
    }

    #[napi]
    pub async fn git_raw(
        &self,
        space_id: String,
        document_id: String,
        rev: String,
        path: String,
    ) -> Result<Option<CoreBody>> {
        let raw =
            self.inner.git.raw(&space_id, &document_id, &rev, &path).await.map_err(napi_err)?;
        Ok(raw.map(|file| CoreBody::sized(file.body, file.size)))
    }

    #[napi]
    pub async fn git_resolve_commit(
        &self,
        space_id: String,
        document_id: String,
        rev: String,
    ) -> Result<Option<String>> {
        self.inner.git.resolve_commit(&space_id, &document_id, &rev).await.map_err(napi_err)
    }

    #[napi]
    pub async fn git_commit(
        &self,
        space_id: String,
        document_id: String,
        request: CoreCommitRequest,
        files: Vec<CoreCommitFile>,
    ) -> Result<CoreCommitResult> {
        let request = CommitRequest {
            branch: request.branch,
            parent: request.parent,
            message: request.message,
            author: CommitAuthor { name: request.author.name, email: request.author.email },
            replace: request.replace.unwrap_or(false),
        };
        let files = files
            .into_iter()
            .map(|file| CommitFile {
                path: file.path,
                content: file.content.map(|content| content.to_vec()),
            })
            .collect();
        let result = self
            .inner
            .git
            .commit(&space_id, &document_id, &request, files)
            .await
            .map_err(napi_err)?;
        Ok(CoreCommitResult {
            commit: result.commit,
            branch: result.branch,
            parent: result.parent,
        })
    }

    /// Answers a smart HTTP request that leaves the repository unchanged.
    #[napi]
    pub async fn git_serve(
        &self,
        space_id: String,
        document_id: String,
        request: String,
        #[napi(ts_arg_type = "(() => Promise<Buffer | null>) | undefined | null")] body: Option<
            BodySource,
        >,
    ) -> Result<CoreBody> {
        let request = service_request(&request)?;
        let response = self
            .inner
            .git
            .serve(&space_id, &document_id, request, body.map(body_from))
            .await
            .map_err(napi_err)?;
        let head = CoreResponseHead {
            status: u32::from(response.status),
            headers: header_pairs(response.headers),
        };
        Ok(CoreBody::response(response.body, head))
    }

    /// Runs a push and publishes the refs it moved.
    #[napi]
    pub async fn git_receive(
        &self,
        space_id: String,
        document_id: String,
        request: String,
        #[napi(ts_arg_type = "(() => Promise<Buffer | null>) | undefined | null")] body: Option<
            BodySource,
        >,
    ) -> Result<CoreGitReceived> {
        let request = service_request(&request)?;
        let received = self
            .inner
            .git
            .receive(&space_id, &document_id, request, body.map(body_from))
            .await
            .map_err(napi_err)?;
        let report = collect_stream(received.response.body).await.map_err(napi_err)?;
        Ok(CoreGitReceived {
            status: u32::from(received.response.status),
            headers: header_pairs(received.response.headers),
            body: Buffer::from(report),
            published: received.published,
        })
    }

    #[napi]
    pub async fn git_lfs_size(
        &self,
        space_id: String,
        document_id: String,
        oid: String,
    ) -> Result<Option<f64>> {
        let size =
            self.inner.git.lfs_size(&space_id, &document_id, &oid).await.map_err(napi_err)?;
        Ok(size.map(|size| size as f64))
    }

    #[napi]
    pub async fn git_lfs_get(
        &self,
        space_id: String,
        document_id: String,
        oid: String,
    ) -> Result<Option<CoreBody>> {
        let object =
            self.inner.git.lfs_get(&space_id, &document_id, &oid).await.map_err(napi_err)?;
        Ok(object.map(|object| CoreBody::sized(object.body, object.size)))
    }

    #[napi]
    pub async fn git_lfs_put(
        &self,
        space_id: String,
        document_id: String,
        oid: String,
        #[napi(ts_arg_type = "() => Promise<Buffer | null>")] body: BodySource,
    ) -> Result<()> {
        self.inner
            .git
            .lfs_put(&space_id, &document_id, &oid, body_from(body))
            .await
            .map_err(napi_err)
    }
}
