//! [`SpaceHandle`]: one space, with its operations grouped by domain.
//!
//! ```ignore
//! let space = platform.space("space_...").await?;
//! let doc = space.documents().get("doc_...").await?;
//! let messages = space.chat().messages(&session_id, None, 50).await?;
//! space.tx(|space| async move {
//!     space.documents().archive(&id, Some(user), None).await?;
//!     space.audit().create(entry).await
//! }).await?;
//! ```
//!
//! The facades are thin: every method calls the module function of the same
//! operation with the handle's store, and the verbs are fixed (`get`, `list`,
//! `create`, `update`, `patch`, `set`, `delete`, plus domain verbs like
//! `archive`). A module function a facade covers is crate-private, so each
//! operation has one public path; the rest stay public and take
//! [`SpaceHandle::store`].

use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::sync::Arc;

use serde_json::{Map, Value};

use crate::acl::{access_tokens, permissions::ResourceType, share_links, store as acl};
use crate::ai::{chat_sessions as chat, usage};
use crate::canvas::{snapshot as canvas_snapshot, store as canvas};
use crate::db::SpaceStore;
use crate::platform::space_work::SpaceWork;
use crate::documents::{
    categories, comments, properties::DocumentPropertyPatch, properties::SpaceProperty, property_store,
    revisions, store as documents, stored_content::StoredDocumentContent,
};
use crate::files::store as files;
use crate::jobs::{run_store as runs, runners, workflow_runs, workflow_schedules as schedules};
use crate::search::{documents as search, embedding::Embedder, indexing};
use crate::secrets::SecretsKey;
use crate::series::{catalog, events, query as series_query, store as series_store};
use crate::space::change_seq::{DocumentWriteOutcome, DocumentWriteResult};
use crate::space::{
    audit_logs, extensions, preferences, space_secrets as secrets, spaces, user_preferences, user_profiles,
};
use crate::Result;

/// One space: its store and in-memory state, and its operations by domain.
/// Cheap to clone; clones share the connection source and the state.
#[derive(Clone)]
pub struct SpaceHandle {
    store: SpaceStore,
}

impl From<SpaceStore> for SpaceHandle {
    fn from(store: SpaceStore) -> Self {
        Self { store }
    }
}

impl SpaceHandle {
    pub fn id(&self) -> &str {
        &self.store.space_id
    }

    /// The store the module functions take.
    pub fn store(&self) -> &SpaceStore {
        &self.store
    }

    /// Run `f` in one transaction; see [`SpaceStore::tx`].
    pub async fn tx<T, F, Fut>(&self, f: F) -> Result<T>
    where
        F: FnOnce(SpaceHandle) -> Fut,
        Fut: Future<Output = Result<T>>,
    {
        self.store.tx(|store| f(SpaceHandle { store })).await
    }

    /// Drop the space's caches after something else wrote to its database;
    /// see [`SpaceStore::invalidate`].
    pub fn invalidate(&self) {
        self.store.invalidate();
    }

    /// The space's own metadata row.
    pub async fn read(&self) -> Result<Option<spaces::Space>> {
        spaces::read_space(&self.store).await
    }

    /// Rename, re-slug and update space-wide preferences; `None` without metadata.
    pub async fn update(
        &self,
        name: &str,
        slug: &str,
        preferences: Option<&[(String, String)]>,
    ) -> Result<Option<spaces::Space>> {
        crate::platform::spaces::update_space(&self.store, name, slug, preferences).await
    }

    /// One background pass over `work`, at the clock's now; returns when the
    /// next pass is due (ms), or `None` when nothing is pending.
    pub async fn run_work(&self, work: &[&dyn SpaceWork]) -> Result<Option<i64>> {
        crate::platform::space_work::run_space_work(&self.store, work).await
    }

    pub fn documents(&self) -> Documents<'_> {
        Documents { s: &self.store }
    }
    pub fn revisions(&self) -> Revisions<'_> {
        Revisions { s: &self.store }
    }
    pub fn comments(&self) -> Comments<'_> {
        Comments { s: &self.store }
    }
    pub fn categories(&self) -> Categories<'_> {
        Categories { s: &self.store }
    }
    pub fn canvas(&self) -> Canvas<'_> {
        Canvas { s: &self.store }
    }
    pub fn files(&self) -> Files<'_> {
        Files { s: &self.store }
    }
    pub fn search(&self) -> Search<'_> {
        Search { s: &self.store }
    }
    pub fn runs(&self) -> Runs<'_> {
        Runs { s: &self.store }
    }
    pub fn schedules(&self) -> Schedules<'_> {
        Schedules { s: &self.store }
    }
    pub fn runners(&self) -> Runners<'_> {
        Runners { s: &self.store }
    }
    pub fn series(&self) -> Series<'_> {
        Series { s: &self.store }
    }
    pub fn access(&self) -> Access<'_> {
        Access { s: &self.store }
    }
    pub fn chat(&self) -> Chat<'_> {
        Chat { s: &self.store }
    }
    pub fn secrets(&self) -> Secrets<'_> {
        Secrets { s: &self.store }
    }
    pub fn extensions(&self) -> Extensions<'_> {
        Extensions { s: &self.store }
    }
    pub fn audit(&self) -> Audit<'_> {
        Audit { s: &self.store }
    }
    pub fn ai(&self) -> Ai<'_> {
        Ai { s: &self.store }
    }
    pub fn preferences(&self) -> Preferences<'_> {
        Preferences { s: &self.store }
    }
}

pub struct Documents<'a> {
    s: &'a SpaceStore,
}

impl Documents<'_> {
    pub async fn get(&self, id: &str) -> Result<Option<documents::DocumentMeta>> {
        documents::get_document(self.s, id).await
    }
    pub async fn get_by_slug(&self, slug: &str) -> Result<Option<documents::DocumentMeta>> {
        documents::get_document_by_slug(self.s, slug).await
    }
    pub async fn content(&self, id: &str) -> Result<Option<String>> {
        documents::get_document_content(self.s, id).await
    }
    pub async fn list(&self, options: documents::ListDocumentsOptions) -> Result<documents::DocumentListing> {
        documents::list_documents(self.s, options).await
    }
    pub async fn children(
        &self,
        parent_id: &str,
        readable: Option<&HashSet<String>>,
        options: documents::DocumentChildrenOptions,
    ) -> Result<documents::DocumentListing> {
        documents::get_document_children(self.s, parent_id, readable, options).await
    }
    pub async fn breadcrumbs(&self, id: &str) -> Result<Vec<documents::BreadcrumbItem>> {
        documents::get_document_breadcrumbs(self.s, id).await
    }
    pub async fn create(
        &self,
        created_by: &str,
        slug: &str,
        stored: StoredDocumentContent,
        options: documents::CreateDocumentOptions,
    ) -> Result<documents::DocumentWithProperties> {
        documents::create_document(self.s, created_by, slug, stored, options).await
    }
    pub async fn update(
        &self,
        id: &str,
        content: &str,
        document_type: Option<Option<String>>,
        expected: Option<&[i64]>,
    ) -> Result<DocumentWriteOutcome<documents::DocumentWithProperties>> {
        documents::update_document(self.s, id, content, document_type, expected).await
    }
    pub async fn set_parent(
        &self,
        id: &str,
        parent_id: Option<&str>,
        expected: Option<&[i64]>,
    ) -> Result<Option<documents::DocumentParentChange>> {
        documents::set_document_parent(self.s, id, parent_id, expected).await
    }
    pub async fn patch_properties(
        &self,
        id: &str,
        patch: &DocumentPropertyPatch,
        user_id: Option<&str>,
        expected: Option<&[i64]>,
    ) -> Result<property_store::PatchDocumentPropertiesResult> {
        property_store::patch_document_properties(self.s, id, patch, user_id, expected).await
    }
    /// The property keys in use, space-wide or under one parent.
    pub async fn properties(&self, parent_id: Option<&str>) -> Result<Vec<SpaceProperty>> {
        property_store::list_space_properties(self.s, parent_id).await
    }
    pub async fn archive(
        &self,
        id: &str,
        user_id: Option<&str>,
        expected: Option<&[i64]>,
    ) -> Result<DocumentWriteResult> {
        documents::archive_document(self.s, id, user_id, expected).await
    }
    pub async fn restore(
        &self,
        id: &str,
        user_id: Option<&str>,
        expected: Option<&[i64]>,
    ) -> Result<DocumentWriteResult> {
        documents::restore_document(self.s, id, user_id, expected).await
    }
    pub async fn delete(&self, id: &str, user_id: Option<&str>, expected: Option<&[i64]>) -> Result<bool> {
        documents::delete_document(self.s, id, user_id, expected).await
    }
}

pub struct Revisions<'a> {
    s: &'a SpaceStore,
}

impl Revisions<'_> {
    pub async fn list(&self, document_id: &str) -> Result<Vec<revisions::RevisionMetadata>> {
        revisions::list_revision_metadata(self.s, document_id).await
    }
    pub async fn get(&self, document_id: &str, rev: i64) -> Result<Option<revisions::Revision>> {
        revisions::get_revision(self.s, document_id, rev).await
    }
    pub async fn create(
        &self,
        document_id: &str,
        content: &str,
        user_id: &str,
        options: revisions::CreateRevisionOptions,
    ) -> Result<revisions::Revision> {
        revisions::create_revision(self.s, document_id, content, user_id, options).await
    }
    pub async fn restore(
        &self,
        document_id: &str,
        rev: i64,
        user_id: &str,
        message: Option<&str>,
    ) -> Result<Option<revisions::RestoredRevision>> {
        revisions::restore_revision(self.s, document_id, rev, user_id, message).await
    }
}

pub struct Comments<'a> {
    s: &'a SpaceStore,
}

impl Comments<'_> {
    pub async fn list(&self, resource_type: &str, resource_id: &str) -> Result<Vec<comments::Comment>> {
        comments::list_comments(self.s, resource_type, resource_id).await
    }
    pub async fn get(&self, id: &str, resource: Option<(&str, &str)>) -> Result<Option<comments::Comment>> {
        comments::get_comment(self.s, id, resource).await
    }
    #[allow(clippy::too_many_arguments)]
    pub async fn create(
        &self,
        resource_type: &str,
        resource_id: &str,
        content: &str,
        created_by: &str,
        parent_id: Option<&str>,
        comment_type: &str,
        reference: Option<&str>,
    ) -> Result<comments::Comment> {
        comments::create_comment(
            self.s,
            resource_type,
            resource_id,
            content,
            created_by,
            parent_id,
            comment_type,
            reference,
        )
        .await
    }
    pub async fn archive(&self, id: &str) -> Result<()> {
        comments::archive_comment(self.s, id).await
    }
}

pub struct Categories<'a> {
    s: &'a SpaceStore,
}

impl Categories<'_> {
    pub async fn list(&self) -> Result<Vec<categories::Category>> {
        categories::list_categories(self.s).await
    }
    pub async fn get(&self, id: &str) -> Result<Option<categories::Category>> {
        categories::get_category(self.s, id).await
    }
    pub async fn create(&self, input: categories::CategoryInput) -> Result<categories::Category> {
        categories::create_category(self.s, input).await
    }
    pub async fn update(&self, id: &str, input: categories::CategoryInput) -> Result<Option<categories::Category>> {
        categories::update_category(self.s, id, input).await
    }
    pub async fn delete(&self, id: &str) -> Result<bool> {
        categories::delete_category(self.s, id).await
    }
}

pub struct Canvas<'a> {
    s: &'a SpaceStore,
}

impl Canvas<'_> {
    /// The canvas's open working set, opened on first use.
    pub async fn working_set(&self, document_id: &str) -> Result<Arc<canvas::CanvasWorkingSet>> {
        canvas::canvas_working_set(self.s, document_id).await
    }
    /// Forget a working set; flush it first.
    pub fn close(&self, document_id: &str) {
        canvas::drop_canvas_working_set(self.s, document_id)
    }
    /// The documents whose working set is open.
    pub fn open(&self) -> Vec<String> {
        canvas::open_canvas_working_sets(self.s)
    }
    pub async fn snapshot(&self, document_id: &str) -> Result<Value> {
        canvas_snapshot::read_canvas_snapshot(self.s, document_id).await
    }
    pub async fn set_snapshot(&self, document_id: &str, next: &Value) -> Result<Vec<String>> {
        canvas::write_canvas_snapshot(self.s, document_id, next).await
    }
}

pub struct Files<'a> {
    s: &'a SpaceStore,
}

impl Files<'_> {
    pub async fn get(&self, path: &str) -> Result<Option<files::FileIndexEntry>> {
        files::get_file_index_entry(self.s, path).await
    }
    pub async fn get_many(&self, paths: &[String]) -> Result<HashMap<String, files::FileIndexEntry>> {
        files::get_file_index_entries(self.s, paths).await
    }
    pub async fn set(&self, entry: files::FileIndexWrite) -> Result<()> {
        files::upsert_file_index_entry(self.s, entry).await
    }
    pub async fn delete(&self, path: &str) -> Result<()> {
        files::delete_file_index_entry(self.s, path).await
    }
}

pub struct Search<'a> {
    s: &'a SpaceStore,
}

impl Search<'_> {
    pub async fn query(
        &self,
        embedder: &dyn Embedder,
        doc_ids: Option<&[String]>,
        query: &str,
        options: &search::SearchDocumentsOptions,
    ) -> Result<search::SearchPage> {
        search::search_documents(self.s, embedder, doc_ids, query, options).await
    }
    pub async fn rebuild(&self, embedder: &dyn Embedder) -> Result<()> {
        indexing::rebuild_search_index(self.s, embedder).await
    }
}

pub struct Runs<'a> {
    s: &'a SpaceStore,
}

impl Runs<'_> {
    pub async fn list(&self, options: &runs::ListRunsOptions) -> Result<runs::RunPage> {
        runs::list_runs(self.s, options).await
    }
    pub async fn get(&self, run_id: &str) -> Result<Option<runs::RunState>> {
        runs::get_run_for_read(self.s, run_id).await
    }
    #[allow(clippy::too_many_arguments)]
    pub async fn create(
        &self,
        series: &dyn runs::RunLogSeries,
        config: &runs::RunStoreConfig,
        document_id: &str,
        created_by: &str,
        initiated_by_user_id: Option<&str>,
        source_extension_id: Option<&str>,
        runtime_inputs: &Map<String, Value>,
    ) -> Result<String> {
        runs::create_run(
            self.s,
            series,
            config,
            document_id,
            created_by,
            initiated_by_user_id,
            source_extension_id,
            runtime_inputs,
        )
        .await
    }
    /// Start a workflow document's run.
    pub async fn start(
        &self,
        series: &dyn runs::RunLogSeries,
        config: &runs::RunStoreConfig,
        document_id: &str,
        live_content: Option<String>,
        options: workflow_runs::StartWorkflowRunOptions,
    ) -> Result<workflow_runs::StartedWorkflowRun> {
        workflow_runs::start_workflow_run(self.s, series, config, document_id, live_content, options).await
    }
    pub async fn cancel(&self, series: &dyn runs::RunLogSeries, config: &runs::RunStoreConfig, run_id: &str) {
        runs::cancel_run(self.s, series, config, run_id).await
    }
    /// An active run as the executor sees it, synchronously; `None` once it settled.
    pub fn active(&self, run_id: &str) -> Option<runs::RunState> {
        runs::get_run(self.s, run_id)
    }
    /// Give an active run the executor's way to stop it.
    pub fn set_abort(&self, run_id: &str, abort: runs::RunAbort) {
        runs::set_run_abort(self.s, run_id, abort)
    }
}

pub struct Schedules<'a> {
    s: &'a SpaceStore,
}

impl Schedules<'_> {
    pub async fn list(&self) -> Result<Vec<schedules::WorkflowDocumentSchedule>> {
        schedules::list_workflow_schedules(self.s).await
    }
    pub async fn get(&self, id: &str) -> Result<Option<schedules::WorkflowDocumentSchedule>> {
        schedules::get_workflow_schedule(self.s, id).await
    }
    pub async fn create(
        &self,
        params: schedules::CreateWorkflowSchedule,
    ) -> Result<schedules::WorkflowDocumentSchedule> {
        schedules::create_workflow_schedule(self.s, params).await
    }
    pub async fn update(
        &self,
        id: &str,
        update: schedules::UpdateWorkflowSchedule,
    ) -> Result<schedules::WorkflowDocumentSchedule> {
        schedules::update_workflow_schedule(self.s, id, update).await
    }
    pub async fn delete(&self, id: &str) -> Result<()> {
        schedules::delete_workflow_schedule(self.s, id).await
    }
}

pub struct Runners<'a> {
    s: &'a SpaceStore,
}

impl Runners<'_> {
    pub async fn list(&self) -> Result<Vec<runners::SpaceRunner>> {
        runners::list_space_runners(self.s).await
    }
    /// Returns the runner and its token, shown once.
    pub async fn create(
        &self,
        key: &SecretsKey,
        input: runners::NewSpaceRunner,
    ) -> Result<(runners::SpaceRunner, String)> {
        runners::create_space_runner(self.s, key, input).await
    }
    pub async fn delete(&self, id: &str) -> Result<bool> {
        runners::delete_space_runner(self.s, id).await
    }
}

pub struct Series<'a> {
    s: &'a SpaceStore,
}

impl Series<'_> {
    pub async fn list(&self) -> Result<Vec<catalog::SeriesRow>> {
        catalog::list_series(self.s).await
    }
    pub async fn get(&self, name: &str) -> Result<Option<catalog::SeriesRow>> {
        catalog::get_series(self.s, name).await
    }
    /// Declares the series, or returns the existing one; the flag says whether it was created.
    pub async fn declare(&self, declaration: &catalog::SeriesDeclaration) -> Result<(catalog::SeriesRow, bool)> {
        catalog::declare_series(self.s, declaration).await
    }
    pub async fn patch(&self, name: &str, patch: &catalog::SeriesPatch) -> Result<catalog::SeriesRow> {
        catalog::patch_series(self.s, name, patch).await
    }
    pub async fn delete(&self, name: &str) -> Result<bool> {
        catalog::delete_series(self.s, name).await
    }
    pub async fn append(&self, name: &str, points: &[Value]) -> Result<series_store::AppendResult> {
        series_store::append_points(self.s, name, points).await
    }
    /// Append event points, declaring the series on first use.
    pub async fn ingest(&self, name: &str, points: &[Value]) -> Result<events::IngestResult> {
        events::ingest_points(self.s, name, points).await
    }
    pub async fn query(
        &self,
        name: &str,
        query: &series_query::SeriesQuery,
        prune: bool,
    ) -> Result<series_query::SeriesQueryResult> {
        series_query::query_series(self.s, name, query, prune).await
    }
}

pub struct Access<'a> {
    s: &'a SpaceStore,
}

impl Access<'_> {
    pub async fn list(&self, resource_type: ResourceType, resource_id: &str) -> Result<Vec<acl::AclEntry>> {
        acl::list_permissions(self.s, resource_type, resource_id).await
    }
    /// Who reaches a document, directly or through its ancestors.
    pub async fn document(&self, document_id: &str) -> Result<Vec<acl::DocumentAccessEntry>> {
        acl::list_document_access(self.s, document_id).await
    }
    pub async fn grant(
        &self,
        resource_type: ResourceType,
        resource_id: &str,
        grantee: &acl::AclGrantee,
        permission: &str,
        actor_user_id: Option<&str>,
    ) -> Result<acl::AclEntry> {
        acl::grant_permission(self.s, resource_type, resource_id, grantee, permission, actor_user_id).await
    }
    pub async fn revoke(
        &self,
        resource_type: ResourceType,
        resource_id: &str,
        grantee: &acl::AclGrantee,
        actor_user_id: Option<&str>,
    ) -> Result<bool> {
        acl::revoke_permission(self.s, resource_type, resource_id, grantee, actor_user_id).await
    }
    pub async fn share_links(
        &self,
        resource: Option<(&str, &[ResourceType])>,
    ) -> Result<Vec<share_links::ShareLinkSummary>> {
        share_links::list_share_links(self.s, resource).await
    }
    /// Returns the link id and its token.
    pub async fn create_share_link(
        &self,
        options: &share_links::CreateShareLinkOptions,
        space_slug: &str,
    ) -> Result<(String, String)> {
        share_links::create_share_link(self.s, options, space_slug).await
    }
    pub async fn revoke_share_link(&self, link_id: &str, actor_user_id: &str) -> Result<bool> {
        share_links::revoke_share_link(self.s, link_id, actor_user_id).await
    }
    pub async fn tokens(&self) -> Result<Vec<access_tokens::AccessTokenSummary>> {
        access_tokens::list_access_tokens(self.s).await
    }
    /// Returns the token id and the token, shown once.
    pub async fn create_token(&self, options: &access_tokens::CreateAccessTokenOptions) -> Result<(String, String)> {
        access_tokens::create_access_token(self.s, options).await
    }
    pub async fn revoke_token(&self, token_id: &str, actor_user_id: Option<&str>) -> Result<bool> {
        access_tokens::revoke_access_token(self.s, token_id, actor_user_id).await
    }
}

pub struct Chat<'a> {
    s: &'a SpaceStore,
}

impl Chat<'_> {
    pub async fn get(&self, session_id: &str) -> Result<Option<chat::StoredChatSession>> {
        chat::get_chat_session(self.s, session_id).await
    }
    pub async fn channels(&self) -> Result<Vec<chat::ChannelListing>> {
        chat::list_channels(self.s).await
    }
    pub async fn threads(&self, parent_session_id: &str) -> Result<Vec<chat::ThreadListing>> {
        chat::list_threads(self.s, parent_session_id).await
    }
    pub async fn create(&self, session: chat::NewChatSession) -> Result<chat::StoredChatSession> {
        chat::create_chat_session(self.s, session).await
    }
    /// Deletes the session and its threads; returns the deleted ids.
    pub async fn delete(&self, session_id: &str, actor_user_id: &str) -> Result<Vec<String>> {
        chat::delete_chat_session(self.s, session_id, actor_user_id).await
    }
    /// Returns the new messages' sequence numbers.
    pub async fn append(&self, session_id: &str, messages: Vec<chat::NewChatMessage>) -> Result<Vec<i64>> {
        chat::append_chat_messages(self.s, session_id, messages).await
    }
    pub async fn messages(
        &self,
        session_id: &str,
        before_seq: Option<i64>,
        limit: usize,
    ) -> Result<Vec<chat::StoredChatMessage>> {
        chat::list_visible_chat_messages(self.s, session_id, before_seq, limit).await
    }
    pub async fn message(&self, session_id: &str, seq: i64) -> Result<Option<chat::StoredChatMessage>> {
        chat::get_chat_message(self.s, session_id, seq).await
    }
}

pub struct Secrets<'a> {
    s: &'a SpaceStore,
}

impl Secrets<'_> {
    pub async fn list(&self) -> Result<Vec<secrets::SpaceSecretMetadata>> {
        secrets::list_space_secrets(self.s).await
    }
    pub async fn get(&self, name: &str) -> Result<Option<secrets::SpaceSecretMetadata>> {
        secrets::get_space_secret_metadata(self.s, name).await
    }
    /// The decrypted value.
    pub async fn value(&self, key: &SecretsKey, name: &str) -> Result<Option<String>> {
        secrets::get_space_secret_value(self.s, key, name).await
    }
    pub async fn set(
        &self,
        key: &SecretsKey,
        name: &str,
        value: &str,
        created_by: &str,
        description: Option<&str>,
    ) -> Result<secrets::SpaceSecretMetadata> {
        secrets::upsert_space_secret(self.s, key, name, value, created_by, description).await
    }
    pub async fn delete(&self, name: &str) -> Result<bool> {
        secrets::delete_space_secret(self.s, name).await
    }
}

pub struct Extensions<'a> {
    s: &'a SpaceStore,
}

impl Extensions<'_> {
    pub async fn list(
        &self,
        include_disabled: bool,
        extract: extensions::ManifestExtractor<'_>,
    ) -> Result<Vec<extensions::Extension>> {
        extensions::list_extensions(self.s, include_disabled, extract).await
    }
    pub async fn get(
        &self,
        id: &str,
        include_disabled: bool,
        extract: extensions::ManifestExtractor<'_>,
    ) -> Result<Option<extensions::Extension>> {
        extensions::get_extension(self.s, id, include_disabled, extract).await
    }
    pub async fn create(
        &self,
        id: &str,
        package: &[u8],
        user_id: &str,
        options: &extensions::CreateExtensionOptions,
        extract: extensions::ManifestExtractor<'_>,
    ) -> Result<extensions::Extension> {
        extensions::create_extension(self.s, id, package, user_id, options, extract).await
    }
    pub async fn update(
        &self,
        id: &str,
        package: &[u8],
        options: &extensions::CreateExtensionOptions,
        extract: extensions::ManifestExtractor<'_>,
    ) -> Result<Option<extensions::Extension>> {
        extensions::update_extension(self.s, id, package, options, extract).await
    }
    pub async fn set_enabled(
        &self,
        id: &str,
        enabled: bool,
        extract: extensions::ManifestExtractor<'_>,
    ) -> Result<Option<extensions::Extension>> {
        extensions::set_extension_enabled(self.s, id, enabled, extract).await
    }
    pub async fn delete(&self, id: &str) -> Result<bool> {
        extensions::delete_extension(self.s, id).await
    }
}

pub struct Audit<'a> {
    s: &'a SpaceStore,
}

impl Audit<'_> {
    pub async fn create(&self, params: audit_logs::CreateAuditLogParams) -> Result<audit_logs::AuditLog> {
        audit_logs::create_audit_log(self.s, params).await
    }
    /// A page of the document's entries and the cursor of the next.
    pub async fn document(
        &self,
        document_id: &str,
        limit: Option<usize>,
        cursor: Option<&str>,
    ) -> Result<(Vec<audit_logs::AuditLog>, Option<String>)> {
        audit_logs::get_audit_logs_for_document(self.s, document_id, limit, cursor).await
    }
    /// A page of the space's entries, newest first, and the cursor of the next.
    pub async fn list(
        &self,
        limit: Option<usize>,
        cursor: Option<&str>,
    ) -> Result<(Vec<audit_logs::AuditLog>, Option<String>)> {
        audit_logs::get_recent_audit_logs(self.s, limit, cursor).await
    }
}

pub struct Ai<'a> {
    s: &'a SpaceStore,
}

impl Ai<'_> {
    pub async fn usage(&self) -> Result<usage::AiUsage> {
        usage::get_ai_usage(self.s).await
    }
    pub async fn set_weekly_token_limit(&self, limit: i64) -> Result<()> {
        usage::set_ai_weekly_token_limit(self.s, limit).await
    }
    pub async fn reserve_tokens(&self, input_tokens: i64) -> Result<usage::AiTokenReservation> {
        usage::reserve_ai_tokens(self.s, input_tokens).await
    }
}

pub struct Preferences<'a> {
    s: &'a SpaceStore,
}

impl Preferences<'_> {
    /// A space-wide preference (`user_id: None`) or one member's.
    pub async fn get(&self, key: &str, user_id: Option<&str>) -> Result<Option<String>> {
        preferences::get_preference(self.s, key, user_id).await
    }
    pub async fn set(&self, key: &str, user_id: Option<&str>, value: &str) -> Result<()> {
        preferences::set_preference(self.s, key, user_id, value).await
    }
    pub async fn user(&self, user_id: &str) -> Result<user_preferences::UserPreferences> {
        user_preferences::get_user_preferences(self.s, user_id).await
    }
    pub async fn set_user(&self, user_id: &str, preferences: &[(String, String)]) -> Result<()> {
        user_preferences::set_user_preferences(self.s, user_id, preferences).await
    }
    pub async fn profile(&self, user_id: &str) -> Result<Option<String>> {
        user_profiles::get_user_profile(self.s, user_id).await
    }
    pub async fn set_profile(&self, user_id: &str, profile: &str) -> Result<()> {
        user_profiles::set_user_profile(self.s, user_id, profile).await
    }
}
