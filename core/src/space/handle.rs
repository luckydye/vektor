use std::collections::{HashMap, HashSet};
use std::future::Future;

use serde_json::{Map, Value};

use crate::acl::actor::Actor;
use crate::acl::{access_tokens as tokens, share_links as links, store as acl};
use crate::ai::chat_sessions as chats;
use crate::blob::ByteStream;
use crate::canvas::{migrate, snapshot, store as canvases};
use crate::db::{Params, SpaceStore};
use crate::documents::{
    categories as category_store, comments as comment_store, properties, property_store,
    property_triggers, revisions as revision_store, store as document_store, stored_content,
};
use crate::files::{image_dimensions, ingest, store as file_store};
use crate::jobs::{
    agent_schedules as agents, run_store, runners as runner_store, workflow_artifacts,
    workflow_schedules as workflows,
};
use crate::quota::{self as quota_store, QuotaKey, QuotaLimits};
use crate::search::{documents as search_documents, indexing};
use crate::series::{catalog, events, maintenance, query as series_query, store as series_store};
use crate::space::change_seq::{self, DocumentWriteOutcome, DocumentWriteResult, DocumentWriteValues};
use crate::space::{
    audit_logs, email_notification_preferences as muting, email_outbox as outbox,
    extensions as extension_store, oauth_integrations as oauth, preferences as preference_store,
    space_secrets as secret_store, spaces, user_preferences, user_profiles,
};
use crate::Result;

/// Everything a frontend does with one space, as one actor. The core makes no access decisions:
/// the caller checks its own policy first and passes the ids a reader may see to listings.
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

    /// Direct database and blob access, for a frontend's own tables and queries.
    pub fn store(&self) -> &SpaceStore {
        &self.store
    }

    pub fn with_actor(&self, actor: Actor) -> SpaceHandle {
        SpaceHandle { store: self.store.with_actor(actor) }
    }

    pub fn with_limits(&self, limits: std::sync::Arc<QuotaLimits>) -> SpaceHandle {
        SpaceHandle { store: self.store.with_limits(limits) }
    }

    /// Runs `f` in one transaction; its changes are published once it commits.
    pub async fn tx<T, F, Fut>(&self, f: F) -> Result<T>
    where
        F: FnOnce(SpaceHandle) -> Fut,
        Fut: Future<Output = Result<T>>,
    {
        self.store.tx(|store| f(SpaceHandle { store })).await
    }

    pub async fn read(&self) -> Result<Option<spaces::Space>> {
        spaces::read_space(&self.store).await
    }

    pub async fn update(
        &self,
        name: &str,
        slug: &str,
        preferences: Option<&[(String, String)]>,
    ) -> Result<Option<spaces::Space>> {
        crate::platform::spaces::update_space(&self.store, name, slug, preferences).await
    }
}

/// One line per operation: the method, its arguments and result, and the function behind it.
macro_rules! facade {
    ($(
        $(#[$group_doc:meta])*
        $group:ident: $Group:ident {
            $( $(#[$doc:meta])* $name:ident($($arg:ident: $ty:ty),*) -> $ret:ty = $path:path; )*
        }
    )*) => {
        impl SpaceHandle {
            $( $(#[$group_doc])* pub fn $group(&self) -> $Group<'_> { $Group { s: &self.store } } )*
        }
        $(
            $(#[$group_doc])*
            pub struct $Group<'a> {
                s: &'a SpaceStore,
            }

            impl $Group<'_> {
                $( $(#[$doc])* pub async fn $name(&self, $($arg: $ty),*) -> Result<$ret> {
                    $path(self.s, $($arg),*).await
                } )*
            }
        )*
    };
}

facade! {
    /// Documents and their content. Content is sanitized unless its type is in `SpaceDeps::raw_content_types`.
    documents: Documents {
        get(id: &str) -> Option<document_store::DocumentMeta> = document_store::get_document;
        get_by_slug(slug: &str) -> Option<document_store::DocumentMeta> = document_store::get_document_by_slug;
        by_ids(ids: &[String]) -> HashMap<String, document_store::DocumentMeta> = document_store::get_documents_by_ids;
        find_by_property(key: &str, value: &str) -> Option<document_store::DocumentMeta> = document_store::find_document_by_property;
        content(id: &str) -> Option<String> = document_store::get_document_content;
        /// Whether the document itself is archived, whatever its ancestors are; `None` when it does not exist.
        archived_state(id: &str) -> Option<bool> = document_store::get_document_auth_state;
        /// True for a missing document too.
        is_readonly(id: &str) -> bool = document_store::document_is_readonly_by_id;
        list(options: document_store::ListDocumentsOptions) -> document_store::DocumentListing = document_store::list_documents;
        archived(parent_id: Option<&str>, readable: Option<&HashSet<String>>, limit: Option<usize>, cursor: Option<&str>) -> (Vec<document_store::DocumentMeta>, Option<String>) = document_store::list_archived_documents;
        pinned(readable: Option<&HashSet<String>>) -> Vec<document_store::DocumentMeta> = document_store::list_pinned_documents;
        by_categories(category_slugs: &[String], readable: Option<&HashSet<String>>, user_email: Option<&str>) -> Vec<(String, Vec<document_store::DocumentMeta>)> = document_store::list_all_documents_by_categories;
        children(parent_id: &str, readable: Option<&HashSet<String>>, options: document_store::DocumentChildrenOptions) -> document_store::DocumentListing = document_store::get_document_children;
        breadcrumbs(id: &str) -> Vec<document_store::BreadcrumbItem> = document_store::get_document_breadcrumbs;
        ancestor_ids(id: &str) -> Vec<String> = acl::get_document_ancestor_ids;
        descendant_ids(root_ids: &[String]) -> HashSet<String> = acl::get_document_descendant_ids;
        parents() -> HashMap<String, Option<String>> = acl::document_parent_map;
        create(slug: &str, content: &str, options: document_store::CreateDocumentOptions) -> document_store::DocumentWithProperties = document_store::create_document;
        /// Creates only while no document carries the same value for the property `unique_key`.
        create_unique(slug: &str, content: &str, unique_key: &str, options: document_store::CreateDocumentOptions) -> document_store::CreateDocumentOutcome = document_store::create_unique_document;
        /// Refused for a readonly document. A canvas is written through its live room; this records the update.
        update(id: &str, content: &str, document_type: Option<Option<String>>, expected: Option<&[i64]>) -> DocumentWriteOutcome<document_store::DocumentWithProperties> = document_store::update_document;
        set_readonly(id: &str, readonly: bool, expected: Option<&[i64]>) -> DocumentWriteResult = document_store::set_document_readonly;
        set_parent(id: &str, parent_id: Option<&str>, expected: Option<&[i64]>) -> Option<document_store::DocumentParentChange> = document_store::set_document_parent;
        archive(id: &str, expected: Option<&[i64]>) -> DocumentWriteResult = document_store::archive_document;
        restore(id: &str, expected: Option<&[i64]>) -> DocumentWriteResult = document_store::restore_document;
        delete(id: &str, expected: Option<&[i64]>) -> bool = document_store::delete_document;
        /// Stores content before a transaction that writes it with `touch`.
        store_content(id: &str, document_type: Option<&str>, content: &str) -> stored_content::StoredDocumentContent = stored_content::store_document_content;
        /// Drops stored content no document ended up using.
        discard_content(content_key: &str) -> () = stored_content::delete_spilled_content;
        /// Writes columns as given: no readonly check and no sanitizing. `guard` is an extra SQL condition.
        touch(id: &str, values: DocumentWriteValues, expected: Option<&[i64]>, guard: Option<(String, Params)>) -> DocumentWriteResult = change_seq::touch_document;
    }

    /// Document properties.
    properties: Properties {
        patch(document_id: &str, patch: &properties::DocumentPropertyPatch, expected: Option<&[i64]>) -> property_store::PatchDocumentPropertiesResult = property_store::patch_document_properties;
        /// The property keys in use below `parent_id`, or in the whole space.
        list(parent_id: Option<&str>) -> Vec<properties::SpaceProperty> = property_store::list_space_properties;
        values(key: &str, options: &property_store::ListPropertyValuesOptions) -> (Vec<String>, bool) = property_store::list_property_values;
        /// False when another document already holds the value.
        insert_unique(document_id: &str, key: &str, value: &str) -> bool = property_store::insert_unique_property;
        rename_column(database_id: &str, from: &str, to: &str) -> property_store::RenamedColumn = property_store::rename_database_column;
        trigger_keys(document_id: &str) -> Vec<String> = property_triggers::trigger_keys;
    }

    revisions: Revisions {
        list(document_id: &str) -> Vec<revision_store::RevisionMetadata> = revision_store::list_revision_metadata;
        get(document_id: &str, rev: i64) -> Option<revision_store::Revision> = revision_store::get_revision;
        metadata(document_id: &str, rev: i64) -> Option<revision_store::RevisionMetadata> = revision_store::get_revision_metadata;
        content(document_id: &str, rev: i64) -> Option<String> = revision_store::get_revision_content;
        canvas_base_key(document_id: &str, rev: i64) -> Option<String> = revision_store::get_canvas_revision_base_key;
        latest_created_at(document_id: &str) -> Option<i64> = revision_store::get_latest_revision_created_at;
        create(document_id: &str, content: &str, options: revision_store::CreateRevisionOptions) -> revision_store::Revision = revision_store::create_revision;
        /// Records the restore and returns the content for the caller to write; refused for a readonly document.
        restore(document_id: &str, rev: i64, message: Option<&str>) -> Option<revision_store::RestoredRevision> = revision_store::restore_revision;
    }

    /// Stored canvases. Live editing belongs to the frontend's own collaboration layer.
    canvases: Canvases {
        snapshot(document_id: &str) -> Value = snapshot::read_canvas_snapshot;
        base_key(document_id: &str) -> String = canvases::canvas_base_key;
        /// Moves a canvas from one base to the next; false when `from` is no longer current.
        commit_base_key(document_id: &str, from: &str, to: &str) -> bool = canvases::commit_base_key;
        collect_garbage(document_id: &str) -> usize = canvases::collect_canvas_garbage;
        migrate() -> () = migrate::migrate_canvases;
    }

    comments: Comments {
        list(resource_type: &str, resource_id: &str) -> Vec<comment_store::Comment> = comment_store::list_comments;
        get(id: &str, resource: Option<(&str, &str)>) -> Option<comment_store::Comment> = comment_store::get_comment;
        create(resource_type: &str, resource_id: &str, content: &str, parent_id: Option<&str>, comment_type: &str, reference: Option<&str>) -> comment_store::Comment = comment_store::create_comment;
        update_references(ids: &[String], reference: &str) -> () = comment_store::update_comment_references;
        archive(id: &str) -> bool = comment_store::archive_comment;
        archive_many(ids: &[String]) -> () = comment_store::archive_comments;
        thread_participants(document_id: &str, reference: Option<&str>, parent_id: Option<&str>) -> Vec<String> = comment_store::list_thread_participant_ids;
    }

    categories: Categories {
        list() -> Vec<category_store::Category> = category_store::list_categories;
        get(id: &str) -> Option<category_store::Category> = category_store::get_category;
        get_by_slug(slug: &str) -> Option<category_store::Category> = category_store::get_category_by_slug;
        create(input: category_store::CategoryInput) -> category_store::Category = category_store::create_category;
        update(id: &str, input: category_store::CategoryInput) -> Option<category_store::Category> = category_store::update_category;
        reorder(ids: &[String]) -> bool = category_store::reorder_categories;
        delete(id: &str) -> bool = category_store::delete_category;
        ids_for_documents(document_ids: &[String]) -> Vec<String> = acl::get_category_ids_for_document_ids;
        document_ids(category_ids: &[String]) -> HashSet<String> = acl::get_document_ids_for_category_roots;
    }

    files: Files {
        get(path: &str) -> Option<file_store::FileIndexEntry> = file_store::get_file_index_entry;
        get_many(paths: &[String]) -> HashMap<String, file_store::FileIndexEntry> = file_store::get_file_index_entries;
        list_by_reference(reference_id: &str) -> Vec<file_store::FileRow> = file_store::list_files_by_reference;
        image_dimensions(url: Option<&str>) -> Option<image_dimensions::ImageDimensions> = file_store::get_upload_image_dimensions;
        store_upload(upload: ingest::NewUpload, body: ByteStream) -> ingest::IndexedUpload = ingest::store_upload;
        delete(path: &str) -> bool = ingest::delete_upload;
        /// Hands out one file whose text the core cannot read; it returns to the queue if never finished.
        claim_text() -> Option<file_store::PendingFileText> = file_store::claim_file_text;
        finish_text(path: &str, text: Option<&str>) -> () = file_store::finish_file_text;
        next_text_at() -> Option<i64> = file_store::next_file_text_at;
    }

    search: Search {
        /// Searches `doc_ids`, or the whole space when `None`.
        query(doc_ids: Option<&[String]>, query: &str, options: &search_documents::SearchDocumentsOptions) -> search_documents::SearchPage = search_documents::search_documents;
        /// Indexes one document; called for each `SpaceChange::SearchRefresh`.
        index_document(document_id: &str) -> () = indexing::update_document_embedding;
        index_stale_documents() -> () = indexing::refresh_stale_document_indexes;
        rebuild() -> () = indexing::rebuild_search_index;
    }

    runs: Runs {
        list(options: &run_store::ListRunsOptions) -> run_store::RunPage = run_store::list_runs;
        get(run_id: &str) -> Option<run_store::RunState> = run_store::get_run_for_read;
        latest_for_document(document_id: &str) -> Option<String> = run_store::get_latest_run_id_for_doc;
        create(document_id: &str, owner: &str, source_extension_id: Option<&str>, runtime_inputs: &Map<String, Value>) -> String = run_store::create_run;
        set_status(run_id: &str, status: run_store::RunStatus) -> () = run_store::set_run_status;
        set_error(run_id: &str, error: &str) -> () = run_store::set_run_error;
        log(run_id: &str, message: &str, level: run_store::RunLogLevel) -> () = run_store::append_run_log;
        drain_logs(run_id: &str) -> () = run_store::drain_run_logs;
        write_result(run_id: &str, output: &Map<String, Value>) -> () = run_store::write_run_result;
        /// Kept encrypted, as a run's inputs and step results can hold secrets.
        write_resume_state(run_id: &str, state: &Map<String, Value>) -> () = workflow_artifacts::write_resume_state;
        read_resume_state(run_id: &str) -> Option<Map<String, Value>> = workflow_artifacts::read_resume_state;
        finalize(run_id: &str) -> () = run_store::finalize_run;
        cancel(run_id: &str) -> () = run_store::cancel_run;
        /// Fails the runs a previous process left unfinished.
        ensure_recovered() -> () = run_store::ensure_space_recovered;
    }

    schedules: Schedules {
        list() -> Vec<workflows::WorkflowDocumentSchedule> = workflows::list_workflow_schedules;
        get(id: &str) -> Option<workflows::WorkflowDocumentSchedule> = workflows::get_workflow_schedule;
        create(params: workflows::CreateWorkflowSchedule) -> workflows::WorkflowDocumentSchedule = workflows::create_workflow_schedule;
        update(id: &str, update: workflows::UpdateWorkflowSchedule) -> Option<workflows::WorkflowDocumentSchedule> = workflows::update_workflow_schedule;
        delete(id: &str) -> bool = workflows::delete_workflow_schedule;
        next_at() -> Option<i64> = workflows::next_workflow_schedule_at;
        claim_due() -> Vec<workflows::WorkflowSchedule> = workflows::claim_due_workflow_schedules;
        create_agent(input: agents::CreateAgentSchedule) -> agents::AgentSchedule = agents::create_agent_schedule;
        agent_triggers(created_by: &str) -> Vec<agents::AgentSchedule> = agents::list_agent_triggers;
        delete_agent_trigger(id: &str) -> bool = agents::delete_agent_trigger;
        create_event_trigger(input: agents::CreateEventTrigger) -> agents::EventTrigger = agents::create_event_trigger;
        event_triggers() -> Vec<agents::EventTrigger> = agents::list_event_triggers;
    }

    runners: Runners {
        list() -> Vec<runner_store::SpaceRunner> = runner_store::list_space_runners;
        list_with_secrets() -> Vec<runner_store::SpaceRunnerWithSecret> = runner_store::list_space_runners_with_secrets;
        create(input: runner_store::NewSpaceRunner) -> runner_store::SpaceRunnerWithSecret = runner_store::create_space_runner;
        set_description(id: &str, description: &Value) -> () = runner_store::set_space_runner_description;
        delete(id: &str) -> bool = runner_store::delete_space_runner;
    }

    series: Series {
        list() -> Vec<catalog::SeriesRow> = catalog::list_series;
        get(name: &str) -> Option<catalog::SeriesRow> = catalog::get_series;
        require(name: &str) -> catalog::SeriesRow = catalog::require_series;
        declare(declaration: &catalog::SeriesDeclaration) -> catalog::DeclaredSeries = catalog::declare_series;
        patch(name: &str, patch: &catalog::SeriesPatch) -> Option<catalog::SeriesRow> = catalog::patch_series;
        delete(name: &str) -> bool = catalog::delete_series;
        ingest(name: &str, points: &[Value]) -> events::IngestResult = events::ingest_points;
        read(name: &str, options: &series_store::ReadOptions) -> series_store::ReadResult = series_store::read_series_points;
        query(name: &str, query: &series_query::SeriesQuery, prune: bool) -> series_query::SeriesQueryResult = series_query::query_series;
        maintain() -> () = maintenance::maintain_space_series;
        next_maintenance_at() -> Option<i64> = maintenance::next_series_maintenance_at;
    }

    /// Grants, access tokens and share links. The core stores them; what a permission allows is the caller's policy.
    access: Access {
        grant(resource_type: &str, resource_id: &str, grantee: &acl::AclGrantee, permission: &str) -> acl::AclEntry = acl::grant_permission;
        revoke(resource_type: &str, resource_id: &str, grantee: &acl::AclGrantee) -> bool = acl::revoke_permission;
        revoke_all_from_user(user_id: &str, target_name: Option<&str>) -> Vec<acl::AclEntry> = acl::revoke_all_user_grants;
        list(resource_type: &str, resource_id: &str) -> Vec<acl::AclEntry> = acl::list_permissions;
        all() -> Vec<acl::AclEntry> = acl::list_all_role_permissions;
        /// Unexpired, unrevoked grants held by the user or any of the groups.
        live_grants(resource_type: &str, resource_ids: &[String], user_id: &str, groups: &[String]) -> Vec<acl::AclRow> = acl::list_live_grants;
        live_grants_on(resource_type: &str, resource_id: &str, user_id: &str, groups: &[String]) -> Vec<acl::AclRow> = acl::list_live_grants_on;
        /// Resource id and permission of every live grant on a resource type.
        levels(resource_type: &str, user_id: &str, groups: &[String]) -> Vec<(String, String)> = acl::list_grant_levels;
        of_user(user_id: &str, groups: &[String], resource_type: Option<&str>) -> Vec<acl::AclEntry> = acl::list_user_permissions;
        /// Everyone with access to a document, directly or through its tree or category.
        document(document_id: &str) -> Vec<acl::DocumentAccessEntry> = acl::list_document_access;
        /// Any live grant on a single document, tree or category.
        resource_scoped_grant(user_id: &str, groups: &[String]) -> Option<(String, String)> = acl::find_resource_scoped_grant;
        resource_scoped_grantees() -> (HashSet<String>, HashSet<String>) = acl::get_resource_scoped_grantees;
        /// Records a change to a role on the whole space. Those are kept by the caller, not here.
        log_space_role(grantee: &acl::AclGrantee, permission: Option<&str>, previous: Option<&str>) -> () = acl::log_space_role;
        /// Deprecated: only databases from before the caller kept the roles hold any.
        drop_space_roles() -> () = acl::drop_space_roles;
        features() -> Vec<acl::AclEntry> = acl::list_feature_permissions;
        feature_grants(feature: &str, user_id: &str, groups: &[String]) -> acl::FeatureGrants = acl::list_live_feature_grants;
        tokens() -> Vec<tokens::AccessTokenSummary> = tokens::list_access_tokens;
        tokens_created_by(user_id: &str) -> Vec<tokens::AccessTokenSummary> = tokens::list_access_tokens_created_by;
        token(token_id: &str) -> Option<tokens::AccessTokenSummary> = tokens::get_access_token;
        token_resources(token_id: &str, resource_type: Option<&str>) -> Vec<tokens::TokenResource> = tokens::list_token_resources;
        create_token(options: &tokens::CreateAccessTokenOptions) -> tokens::CreatedAccessToken = tokens::create_access_token;
        /// The live token behind a secret.
        validate_token(token: &str) -> Option<tokens::ValidatedToken> = tokens::lookup_access_token;
        touch_token(token_id: &str) -> () = tokens::touch_access_token;
        revoke_token(token_id: &str) -> bool = tokens::revoke_access_token;
        delete_token(token_id: &str) -> bool = tokens::delete_access_token;
        token_issuer(principal_id: &str) -> Option<String> = acl::token_issuer_id;
        has_credential_grant(principal_id: &str) -> bool = tokens::has_credential_grant;
        share_links(resource: Option<(&str, &[String])>) -> Vec<links::ShareLinkSummary> = links::list_share_links;
        share_link(link_id: &str) -> Option<links::ShareLinkSummary> = links::get_share_link;
        create_share_link(options: &links::CreateShareLinkOptions) -> String = links::create_share_link;
        validate_share_link(link_id: &str) -> Option<acl::AclRow> = links::validate_share_link;
        check_share_link_password(link_id: &str, password: Option<&str>) -> bool = links::check_share_link_password;
        touch_share_link(link_id: &str) -> () = links::mark_share_link_used;
        revoke_share_link(link_id: &str) -> bool = links::revoke_share_link;
    }

    chat: Chat {
        get(session_id: &str) -> Option<chats::StoredChatSession> = chats::get_chat_session;
        channels(viewer_id: &str) -> Vec<chats::ChannelListing> = chats::list_channels;
        threads(parent_session_id: &str) -> Vec<chats::ThreadListing> = chats::list_threads;
        create(session: chats::NewChatSession) -> chats::StoredChatSession = chats::create_chat_session;
        update_channel(channel_id: &str, patch: chats::ChannelPatch) -> () = chats::update_channel;
        update_state(session_id: &str, state: &chats::ChatSessionState) -> () = chats::update_chat_session_state;
        delete(session_id: &str) -> Vec<String> = chats::delete_chat_session;
        shell_snapshot(session_id: &str) -> Option<Vec<u8>> = chats::read_shell_snapshot;
        save_shell_snapshot(session_id: &str, snapshot: Vec<u8>) -> () = chats::save_shell_snapshot;
        is_archived(archived: bool, parent_session_id: Option<&str>) -> bool = chats::is_chat_session_archived;
        messages(session_id: &str, before_seq: Option<i64>, limit: usize) -> Vec<chats::StoredChatMessage> = chats::list_visible_chat_messages;
        messages_after(session_id: &str, after_seq: i64) -> Vec<chats::StoredChatMessage> = chats::list_chat_messages_after;
        messages_for_tool_call(session_id: &str, call_id: &str) -> Vec<chats::StoredChatMessage> = chats::list_chat_messages_for_tool_call;
        message(session_id: &str, seq: i64) -> Option<chats::StoredChatMessage> = chats::get_chat_message;
        append(session_id: &str, messages: Vec<chats::NewChatMessage>) -> Vec<i64> = chats::append_chat_messages;
        revert(session_id: &str, seq: i64) -> () = chats::revert_chat_messages;
        settle_pending(session_id: &str) -> () = chats::settle_pending_chat_messages;
        restore_interrupted(note: &str) -> Vec<String> = chats::restore_interrupted_chat_turns;
        last_user_seq(session_id: &str) -> i64 = chats::last_user_seq;
        mark_read(session_id: &str, viewer_id: &str, through_seq: Option<i64>) -> i64 = chats::mark_chat_read;
        count_consecutive_bot_messages(session_id: &str) -> usize = chats::count_consecutive_bot_messages;
        count_managed_bots(parent_id: &str) -> i64 = chats::count_managed_bots;
        count_channels_created_by(created_by: &str) -> i64 = chats::count_channels_created_by;
    }

    quota: Quota {
        usage(key: QuotaKey) -> quota_store::QuotaUsage = quota_store::usage;
        reserve(key: QuotaKey, amount: i64) -> quota_store::QuotaReservation = quota_store::reserve;
        settle(reservation: &quota_store::QuotaReservation, actual: Option<i64>) -> () = quota_store::settle;
    }

    secrets: Secrets {
        list() -> Vec<secret_store::SpaceSecretMetadata> = secret_store::list_space_secrets;
        get(name: &str) -> Option<secret_store::SpaceSecretMetadata> = secret_store::get_space_secret_metadata;
        has(name: &str) -> bool = secret_store::has_space_secret;
        value(name: &str) -> Option<String> = secret_store::get_space_secret_value;
        set(name: &str, value: &str, description: Option<&str>) -> secret_store::SpaceSecretMetadata = secret_store::upsert_space_secret;
        delete(name: &str) -> bool = secret_store::delete_space_secret;
    }

    extensions: Extensions {
        list_with_errors(include_disabled: bool) -> (Vec<extension_store::Extension>, Vec<extension_store::ExtensionManifestLoadError>) = extension_store::list_extensions_with_errors;
        get(id: &str, include_disabled: bool) -> Option<extension_store::Extension> = extension_store::get_extension;
        package(id: &str) -> Option<Vec<u8>> = extension_store::get_extension_package;
        find_for_route(route_path: &str) -> Option<(extension_store::Extension, Value)> = extension_store::find_extension_for_route;
        create(id: &str, package: &[u8], options: &extension_store::CreateExtensionOptions) -> extension_store::Extension = extension_store::create_extension;
        update(id: &str, package: &[u8], options: &extension_store::CreateExtensionOptions) -> Option<extension_store::Extension> = extension_store::update_extension;
        set_enabled(id: &str, enabled: bool) -> Option<extension_store::Extension> = extension_store::set_extension_enabled;
        delete(id: &str) -> bool = extension_store::delete_extension;
        versions(id: &str) -> Vec<extension_store::ExtensionVersion> = extension_store::list_versions;
        restore_version(id: &str, version_id: i64) -> Option<extension_store::Extension> = extension_store::restore_version;
        drafts() -> Vec<extension_store::ExtensionDraft> = extension_store::list_drafts;
        draft_package(id: &str) -> Option<Vec<u8>> = extension_store::draft_package;
        save_draft(id: &str, package: &[u8]) -> extension_store::ExtensionDraft = extension_store::save_draft;
        apply_draft(id: &str, expected: &str) -> Option<extension_store::Extension> = extension_store::apply_draft;
        discard_draft(id: &str) -> bool = extension_store::discard_draft;
    }

    audit: Audit {
        create(params: audit_logs::CreateAuditLogParams) -> audit_logs::AuditLog = audit_logs::create_audit_log;
        /// Like `create`, with the details already serialized to JSON.
        create_raw(params: audit_logs::CreateAuditLogParams, details: Option<String>) -> audit_logs::AuditLog = audit_logs::create_audit_log_raw;
        list(limit: Option<usize>, cursor: Option<&str>) -> audit_logs::AuditLogPage = audit_logs::get_recent_audit_logs;
        document(document_id: &str, limit: Option<usize>, cursor: Option<&str>) -> audit_logs::AuditLogPage = audit_logs::get_audit_logs_for_document;
        document_contributors(document_id: &str) -> Vec<String> = audit_logs::list_document_contributor_ids;
    }

    preferences: Preferences {
        space() -> spaces::Preferences = spaces::list_space_preferences;
        get(key: &str, user_id: Option<&str>) -> Option<String> = preference_store::get_preference;
        set(key: &str, user_id: Option<&str>, value: &str) -> () = preference_store::set_preference;
        user(user_id: &str) -> user_preferences::UserPreferences = user_preferences::get_user_preferences;
        set_user(user_id: &str, preferences: &[(String, String)]) -> () = user_preferences::set_user_preferences;
        profile(user_id: &str) -> Option<String> = user_profiles::get_user_profile;
        set_profile(user_id: &str, profile: &str) -> () = user_profiles::set_user_profile;
    }

    /// The outbox of notification emails and who muted them; sending is the frontend's job.
    emails: Emails {
        enqueue(notification: &outbox::EmailNotificationInit, recipient_user_ids: &[String]) -> u64 = outbox::insert_email_notifications;
        next_at() -> Option<i64> = outbox::next_email_notification_at;
        claim_due(limit: i64) -> Vec<outbox::EmailNotificationOutbox> = outbox::claim_due_email_notifications;
        mark_sent(id: &str) -> () = outbox::mark_email_notification_sent;
        mark_skipped(id: &str, reason: &str) -> () = outbox::mark_email_notification_skipped;
        retry(row: &outbox::EmailNotificationOutbox, error: &str) -> () = outbox::retry_email_notification;
        is_muted(user_id: &str, document_id: Option<&str>) -> bool = muting::is_email_muted;
        muted_users(user_ids: &[String], document_id: Option<&str>) -> HashSet<String> = muting::get_email_muted_user_ids;
        set_muted(user_id: &str, muted: bool, document_id: Option<&str>) -> () = muting::set_email_muted;
    }

    /// Users' connections to external OAuth providers.
    integrations: Integrations {
        list(user_id: &str) -> Vec<oauth::OAuthIntegrationConnection> = oauth::list_oauth_integrations_for_user;
        get(user_id: &str, provider: &str) -> Option<oauth::OAuthIntegrationConnection> = oauth::get_oauth_integration_for_user;
        by_external_account(provider: &str, external_account_id: &str) -> Option<oauth::OAuthIntegrationConnection> = oauth::get_oauth_integration_by_external_account;
        credential(user_id: &str, provider: &str) -> Option<oauth::OAuthIntegrationCredential> = oauth::get_oauth_integration_credential_for_user;
        upsert(user_id: &str, provider: &str, external_account_id: &str, external_username: Option<&str>, instance_url: Option<&str>, client_id: Option<&str>, token_set: &oauth::OAuthIntegrationTokenSet) -> oauth::OAuthIntegrationConnection = oauth::upsert_oauth_integration_for_user;
        update_tokens(integration_id: &str, token_set: &oauth::OAuthIntegrationTokenSet) -> () = oauth::update_oauth_integration_token_set;
        set_ai_model(user_id: &str, provider: &str, ai_model: Option<&str>) -> () = oauth::set_oauth_integration_ai_model;
        delete(user_id: &str, provider: &str) -> bool = oauth::delete_oauth_integration_for_user;
        create_state(user_id: &str, provider: &str, state: &str, code_verifier: &str, redirect_to: Option<&str>, instance_url: Option<&str>, ttl_secs: i64) -> () = oauth::create_oauth_integration_state;
        consume_state(user_id: &str, provider: &str, state: &str) -> Option<oauth::OAuthIntegrationStateData> = oauth::consume_oauth_integration_state;
    }
}
