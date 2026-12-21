use napi::bindgen_prelude::*;
use napi_derive::napi;
use serde::Serialize;

use vektor_core::blob::collect_stream;
use vektor_core::git::{CommitFile, CommitRequest, ServiceRequest};

use crate::body::{body_from, BodySource, CoreBody};
use crate::napi_err;
use crate::platform::CorePlatform;

fn to_json<T: Serialize>(value: &T) -> Result<String> {
    serde_json::to_string(value).map_err(|error| Error::from_reason(error.to_string()))
}

fn service_request(raw: &str) -> Result<ServiceRequest> {
    serde_json::from_str(raw)
        .map_err(|error| Error::from_reason(format!("invalid git request: {error}")))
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
    pub headers: Vec<Vec<String>>,
    pub body: Buffer,
    /// False when another push moved the same refs first.
    pub published: bool,
}

#[napi]
impl CorePlatform {
    #[napi]
    pub async fn git_overview(&self, space_id: String, document_id: String) -> Result<String> {
        to_json(&self.inner.git.overview(&space_id, &document_id).await.map_err(napi_err)?)
    }

    #[napi]
    pub async fn git_log(
        &self,
        space_id: String,
        document_id: String,
        rev: String,
        limit: u32,
    ) -> Result<String> {
        to_json(&self.inner.git.log(&space_id, &document_id, &rev, limit).await.map_err(napi_err)?)
    }

    #[napi]
    pub async fn git_tree(
        &self,
        space_id: String,
        document_id: String,
        rev: String,
        path: String,
    ) -> Result<Option<String>> {
        let tree =
            self.inner.git.tree(&space_id, &document_id, &rev, &path).await.map_err(napi_err)?;
        tree.as_ref().map(to_json).transpose()
    }

    #[napi]
    pub async fn git_blob(
        &self,
        space_id: String,
        document_id: String,
        rev: String,
        path: String,
    ) -> Result<Option<String>> {
        let blob =
            self.inner.git.blob(&space_id, &document_id, &rev, &path).await.map_err(napi_err)?;
        blob.as_ref().map(to_json).transpose()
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
        Ok(raw.map(|file| {
            CoreBody::new(file.body, Some(serde_json::json!({ "size": file.size }).to_string()))
        }))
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
        request: String,
        files: Vec<CoreCommitFile>,
    ) -> Result<String> {
        let request: CommitRequest = serde_json::from_str(&request)
            .map_err(|error| Error::from_reason(format!("invalid commit: {error}")))?;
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
        to_json(&result)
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
        let meta =
            serde_json::json!({ "status": response.status, "headers": response.headers }).to_string();
        Ok(CoreBody::new(response.body, Some(meta)))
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
            headers: received
                .response
                .headers
                .into_iter()
                .map(|(name, value)| vec![name, value])
                .collect(),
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
        Ok(object.map(|object| {
            CoreBody::new(object.body, Some(serde_json::json!({ "size": object.size }).to_string()))
        }))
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
