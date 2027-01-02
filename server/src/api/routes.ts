import * as personalAccessToken from "./routes/access-token.ts";
import * as personalAccessTokens from "./routes/access-tokens.ts";
import * as authAll from "./routes/auth/all.ts";
import * as authCli from "./routes/auth/cli.ts";
import * as authCliToken from "./routes/auth/cli-token.ts";
import * as chatAcp from "./routes/chat/acp.ts";
import * as chatCompletions from "./routes/chat/completions.ts";
import * as localAgents from "./routes/local-agents.ts";
import * as marketplaceExtension from "./routes/marketplace/extension.ts";
import * as marketplaceExtensions from "./routes/marketplace/extensions.ts";
import * as mcp from "./routes/mcp.ts";
import * as openapi from "./routes/openapi.ts";
import * as proxyMedia from "./routes/proxy-media.ts";
import * as quotaPolicies from "./routes/quota-policies.ts";
import * as quotaPolicyRoute from "./routes/quota-policy.ts";
import * as crossSpaceSearch from "./routes/search.ts";
import * as spaceSlug from "./routes/space-slug.ts";
import * as accessToken from "./routes/spaces/access-token.ts";
import * as accessTokens from "./routes/spaces/access-tokens.ts";
import * as agentTrigger from "./routes/spaces/agent-trigger.ts";
import * as agentTriggers from "./routes/spaces/agent-triggers.ts";
import * as spaceAuditLogs from "./routes/spaces/audit-logs.ts";
import * as availableRunners from "./routes/spaces/available-runners.ts";
import * as categories from "./routes/spaces/categories.ts";
import * as category from "./routes/spaces/category.ts";
import * as chatSession from "./routes/spaces/chat-session.ts";
import * as chatSessionApprovals from "./routes/spaces/chat-session-approvals.ts";
import * as chatSessionDirectMessage from "./routes/spaces/chat-session-direct-message.ts";
import * as chatSessionEvents from "./routes/spaces/chat-session-events.ts";
import * as chatSessionMessages from "./routes/spaces/chat-session-messages.ts";
import * as chatSessionRead from "./routes/spaces/chat-session-read.ts";
import * as chatSessionRevert from "./routes/spaces/chat-session-revert.ts";
import * as chatSessionRoleProposals from "./routes/spaces/chat-session-role-proposals.ts";
import * as chatSessions from "./routes/spaces/chat-sessions.ts";
import * as spaceComments from "./routes/spaces/comments.ts";
import * as commentsStop from "./routes/spaces/comments-stop.ts";
import * as document from "./routes/spaces/document.ts";
import * as documentAccess from "./routes/spaces/document-access.ts";
import * as documentBreadcrumbs from "./routes/spaces/document-breadcrumbs.ts";
import * as documentCanvas from "./routes/spaces/document-canvas.ts";
import * as documentCanvasLines from "./routes/spaces/document-canvas-lines.ts";
import * as documentCanvasRender from "./routes/spaces/document-canvas-render.ts";
import * as documentColumnRename from "./routes/spaces/document-column-rename.ts";
import * as documentContributors from "./routes/spaces/document-contributors.ts";
import * as documentDiff from "./routes/spaces/document-diff.ts";
import * as documentEdit from "./routes/spaces/document-edit.ts";
import * as documentRevisions from "./routes/spaces/document-revisions.ts";
import * as documents from "./routes/spaces/documents.ts";
import * as extension from "./routes/spaces/extension.ts";
import * as extensionApp from "./routes/spaces/extension-app.ts";
import * as extensionAsset from "./routes/spaces/extension-assets.ts";
import * as extensionDraft from "./routes/spaces/extension-draft.ts";
import * as extensionDrafts from "./routes/spaces/extension-drafts.ts";
import * as extensionInstall from "./routes/spaces/extension-install.ts";
import * as extensionPackage from "./routes/spaces/extension-package.ts";
import * as extensionVersions from "./routes/spaces/extension-versions.ts";
import * as extensions from "./routes/spaces/extensions.ts";
import * as integration from "./routes/spaces/integration.ts";
import * as integrationCallback from "./routes/spaces/integration-callback.ts";
import * as integrationConnect from "./routes/spaces/integration-connect.ts";
import * as integrationProxy from "./routes/spaces/integration-proxy.ts";
import * as integrationStart from "./routes/spaces/integration-start.ts";
import * as integrations from "./routes/spaces/integrations.ts";
import * as invitation from "./routes/spaces/invitation.ts";
import * as invitations from "./routes/spaces/invitations.ts";
import * as jobBlob from "./routes/spaces/job-blob.ts";
import * as jobsRun from "./routes/spaces/jobs-run.ts";
import * as leave from "./routes/spaces/leave.ts";
import * as members from "./routes/spaces/members.ts";
import * as spaceNotificationPreference from "./routes/spaces/notification-preference.ts";
import * as permissions from "./routes/spaces/permissions.ts";
import * as permissionsMe from "./routes/spaces/permissions-me.ts";
import * as properties from "./routes/spaces/properties.ts";
import * as propertyValues from "./routes/spaces/property-values.ts";
import * as runCall from "./routes/spaces/run-call.ts";
import * as runner from "./routes/spaces/runner.ts";
import * as runnerDescribe from "./routes/spaces/runner-describe.ts";
import * as runners from "./routes/spaces/runners.ts";
import * as search from "./routes/spaces/search.ts";
import * as searchRebuild from "./routes/spaces/search-rebuild.ts";
import * as secret from "./routes/spaces/secret.ts";
import * as secrets from "./routes/spaces/secrets.ts";
import * as series from "./routes/spaces/series.ts";
import * as seriesIndex from "./routes/spaces/series-index.ts";
import * as seriesPoints from "./routes/spaces/series-points.ts";
import * as seriesQuery from "./routes/spaces/series-query.ts";
import * as settingsLimits from "./routes/spaces/settings-limits.ts";
import * as shareLink from "./routes/spaces/share-link.ts";
import * as shareLinks from "./routes/spaces/share-links.ts";
import * as space from "./routes/spaces/space.ts";
import * as spaces from "./routes/spaces/spaces.ts";
import * as uploadFile from "./routes/spaces/upload-file.ts";
import * as uploads from "./routes/spaces/uploads.ts";
import * as workflowRun from "./routes/spaces/workflow-run.ts";
import * as workflowRuns from "./routes/spaces/workflow-runs.ts";
import * as workflowSchedule from "./routes/spaces/workflow-schedule.ts";
import * as workflowSchedules from "./routes/spaces/workflow-schedules.ts";
import * as transcribeOnDevice from "./routes/transcribe/on-device.ts";
import * as transcribeOnDeviceAsset from "./routes/transcribe/on-device-asset.ts";
import * as transcribe from "./routes/transcribe.ts";
import * as urlMetadata from "./routes/url-metadata.ts";
import * as usersAvatar from "./routes/users/avatar.ts";
import * as usersInvitations from "./routes/users/invitations.ts";
import * as usersMe from "./routes/users/me.ts";
import * as usersMeAvatar from "./routes/users/me-avatar.ts";
import * as usersSuggestions from "./routes/users/suggestions.ts";
import * as users from "./routes/users/users.ts";
import * as wellKnownJwks from "./routes/well-known/jwks.ts";
import * as wellKnownOauthAuthorizationServer from "./routes/well-known/oauth-authorization-server.ts";
import * as wellKnownOauthProtectedResource from "./routes/well-known/oauth-protected-resource.ts";
import * as wellKnownVektor from "./routes/well-known/vektor.ts";
import type { ApiRoute } from "./server/types.ts";

export type { ApiRoute };

export const apiRoutes: ApiRoute[] = [
  { pattern: "/.well-known/vektor", module: wellKnownVektor },
  { pattern: "/.well-known/jwks.json", module: wellKnownJwks },
  {
    pattern: "/.well-known/oauth-authorization-server",
    module: wellKnownOauthAuthorizationServer,
  },
  {
    pattern: "/.well-known/oauth-authorization-server/api/auth",
    module: wellKnownOauthAuthorizationServer,
  },
  {
    pattern: "/.well-known/oauth-protected-resource",
    module: wellKnownOauthProtectedResource,
  },
  {
    pattern: "/.well-known/oauth-protected-resource/api/mcp",
    module: wellKnownOauthProtectedResource,
  },

  { pattern: "/api/auth/[...all]", module: authAll },

  { pattern: "/api/mcp", module: mcp },

  { pattern: "/api/v1/auth/cli", module: authCli },
  { pattern: "/api/v1/auth/cli/token", module: authCliToken },

  { pattern: "/api/v1/chat/acp", module: chatAcp },
  { pattern: "/api/v1/chat/completions", module: chatCompletions },
  { pattern: "/api/v1/local-agents", module: localAgents },

  { pattern: "/api/v1/spaces", module: spaces },
  { pattern: "/api/v1/spaces/[spaceId]", module: space },
  { pattern: "/api/v1/spaces/[spaceId]/audit-logs", module: spaceAuditLogs },
  { pattern: "/api/v1/spaces/[spaceId]/invitations", module: invitations },
  {
    pattern: "/api/v1/spaces/[spaceId]/invitations/[invitationId]",
    module: invitation,
  },
  { pattern: "/api/v1/spaces/[spaceId]/leave", module: leave },
  { pattern: "/api/v1/spaces/[spaceId]/members", module: members },
  {
    pattern: "/api/v1/spaces/[spaceId]/notification-preference",
    module: spaceNotificationPreference,
  },
  { pattern: "/api/v1/spaces/[spaceId]/properties", module: properties },
  { pattern: "/api/v1/spaces/[spaceId]/properties/values", module: propertyValues },

  { pattern: "/api/v1/spaces/[spaceId]/access-tokens", module: accessTokens },
  { pattern: "/api/v1/spaces/[spaceId]/access-tokens/[tokenId]", module: accessToken },

  { pattern: "/api/v1/spaces/[spaceId]/chat/sessions", module: chatSessions },
  {
    pattern: "/api/v1/spaces/[spaceId]/chat/sessions/[sessionId]",
    module: chatSession,
  },
  {
    pattern: "/api/v1/spaces/[spaceId]/chat/sessions/[sessionId]/direct-message",
    module: chatSessionDirectMessage,
  },
  {
    pattern: "/api/v1/spaces/[spaceId]/chat/sessions/[sessionId]/messages",
    module: chatSessionMessages,
  },
  {
    pattern: "/api/v1/spaces/[spaceId]/chat/sessions/[sessionId]/read",
    module: chatSessionRead,
  },
  {
    pattern: "/api/v1/spaces/[spaceId]/chat/sessions/[sessionId]/events",
    module: chatSessionEvents,
  },
  {
    pattern: "/api/v1/spaces/[spaceId]/chat/sessions/[sessionId]/approvals",
    module: chatSessionApprovals,
  },
  {
    pattern: "/api/v1/spaces/[spaceId]/chat/sessions/[sessionId]/role-proposals",
    module: chatSessionRoleProposals,
  },
  {
    pattern: "/api/v1/spaces/[spaceId]/chat/sessions/[sessionId]/revert",
    module: chatSessionRevert,
  },

  { pattern: "/api/v1/spaces/[spaceId]/categories", module: categories },
  { pattern: "/api/v1/spaces/[spaceId]/categories/[id]", module: category },

  { pattern: "/api/v1/spaces/[spaceId]/comments", module: spaceComments },
  {
    pattern: "/api/v1/spaces/[spaceId]/documents/[documentId]/comments/stop",
    module: commentsStop,
  },

  { pattern: "/api/v1/spaces/[spaceId]/documents", module: documents },
  { pattern: "/api/v1/spaces/[spaceId]/documents/[documentId]", module: document },
  {
    pattern: "/api/v1/spaces/[spaceId]/documents/[documentId]/access",
    module: documentAccess,
  },
  {
    pattern: "/api/v1/spaces/[spaceId]/documents/[documentId]/breadcrumbs",
    module: documentBreadcrumbs,
  },
  {
    pattern: "/api/v1/spaces/[spaceId]/documents/[documentId]/columns/rename",
    module: documentColumnRename,
  },
  {
    pattern: "/api/v1/spaces/[spaceId]/documents/[documentId]/contributors",
    module: documentContributors,
  },
  {
    pattern: "/api/v1/spaces/[spaceId]/documents/[documentId]/diff",
    module: documentDiff,
  },
  {
    pattern: "/api/v1/spaces/[spaceId]/documents/[documentId]/edit",
    module: documentEdit,
  },
  {
    pattern: "/api/v1/spaces/[spaceId]/documents/[documentId]/canvas",
    module: documentCanvas,
  },
  {
    pattern: "/api/v1/spaces/[spaceId]/documents/[documentId]/canvas/lines",
    module: documentCanvasLines,
  },
  {
    pattern: "/api/v1/spaces/[spaceId]/documents/[documentId]/canvas/render",
    module: documentCanvasRender,
  },
  {
    pattern: "/api/v1/spaces/[spaceId]/documents/[documentId]/revisions",
    module: documentRevisions,
  },

  { pattern: "/api/v1/marketplace/extensions", module: marketplaceExtensions },
  {
    pattern: "/api/v1/marketplace/extensions/[extensionId]",
    module: marketplaceExtension,
  },

  { pattern: "/api/v1/spaces/[spaceId]/extensions", module: extensions },
  { pattern: "/api/v1/spaces/[spaceId]/extensions/install", module: extensionInstall },
  { pattern: "/api/v1/spaces/[spaceId]/extensions/[extensionId]", module: extension },
  {
    pattern: "/api/v1/spaces/[spaceId]/extensions/[extensionId]/package",
    module: extensionPackage,
  },
  {
    pattern: "/api/v1/spaces/[spaceId]/extensions/[extensionId]/app",
    module: extensionApp,
  },
  {
    pattern: "/api/v1/spaces/[spaceId]/extensions/[extensionId]/versions",
    module: extensionVersions,
  },
  { pattern: "/api/v1/spaces/[spaceId]/extension-drafts", module: extensionDrafts },
  {
    pattern: "/api/v1/spaces/[spaceId]/extension-drafts/[extensionId]",
    module: extensionDraft,
  },
  {
    pattern: "/api/v1/spaces/[spaceId]/extensions/[extensionId]/assets/[...path]",
    module: extensionAsset,
  },

  { pattern: "/api/v1/spaces/[spaceId]/integrations", module: integrations },
  { pattern: "/api/v1/spaces/[spaceId]/integrations/[provider]", module: integration },
  {
    pattern: "/api/v1/spaces/[spaceId]/integrations/[provider]/connect",
    module: integrationConnect,
  },
  {
    pattern: "/api/v1/spaces/[spaceId]/integrations/[provider]/start",
    module: integrationStart,
  },
  {
    pattern: "/api/v1/spaces/[spaceId]/integrations/[provider]/callback",
    module: integrationCallback,
  },
  {
    pattern: "/api/v1/spaces/[spaceId]/integrations/[provider]/proxy",
    module: integrationProxy,
  },

  { pattern: "/api/v1/spaces/[spaceId]/jobs/blobs/[blobId]", module: jobBlob },
  { pattern: "/api/v1/spaces/[spaceId]/jobs/run", module: jobsRun },

  { pattern: "/api/v1/spaces/[spaceId]/permissions", module: permissions },
  { pattern: "/api/v1/spaces/[spaceId]/permissions/me", module: permissionsMe },

  { pattern: "/api/v1/spaces/[spaceId]/search", module: search },
  { pattern: "/api/v1/spaces/[spaceId]/search/rebuild", module: searchRebuild },

  { pattern: "/api/v1/spaces/[spaceId]/runners", module: runners },
  { pattern: "/api/v1/spaces/[spaceId]/runners/[runnerId]", module: runner },
  {
    pattern: "/api/v1/spaces/[spaceId]/runners/[runnerId]/describe",
    module: runnerDescribe,
  },
  { pattern: "/api/v1/spaces/[spaceId]/runs/[runId]/call", module: runCall },
  { pattern: "/api/v1/spaces/[spaceId]/secrets", module: secrets },
  { pattern: "/api/v1/spaces/[spaceId]/secrets/[name]", module: secret },

  { pattern: "/api/v1/spaces/[spaceId]/series", module: seriesIndex },
  { pattern: "/api/v1/spaces/[spaceId]/series/[name]", module: series },
  { pattern: "/api/v1/spaces/[spaceId]/series/[name]/points", module: seriesPoints },
  { pattern: "/api/v1/spaces/[spaceId]/series/[name]/query", module: seriesQuery },

  {
    pattern: "/api/v1/spaces/[spaceId]/settings/limits",
    module: settingsLimits,
  },

  { pattern: "/api/v1/spaces/[spaceId]/shares", module: shareLinks },
  { pattern: "/api/v1/spaces/[spaceId]/shares/[linkId]", module: shareLink },

  { pattern: "/api/v1/spaces/[spaceId]/uploads", module: uploads },
  { pattern: "/api/v1/spaces/[spaceId]/uploads/[...path]", module: uploadFile },

  { pattern: "/api/v1/spaces/[spaceId]/available-runners", module: availableRunners },

  { pattern: "/api/v1/spaces/[spaceId]/agent-triggers", module: agentTriggers },
  {
    pattern: "/api/v1/spaces/[spaceId]/agent-triggers/[triggerId]",
    module: agentTrigger,
  },

  { pattern: "/api/v1/spaces/[spaceId]/workflows/runs", module: workflowRuns },
  { pattern: "/api/v1/spaces/[spaceId]/workflows/runs/[runId]", module: workflowRun },
  { pattern: "/api/v1/spaces/[spaceId]/workflows/schedules", module: workflowSchedules },
  {
    pattern: "/api/v1/spaces/[spaceId]/workflows/schedules/[scheduleId]",
    module: workflowSchedule,
  },

  { pattern: "/api/v1/access-tokens", module: personalAccessTokens },
  { pattern: "/api/v1/access-tokens/[tokenId]", module: personalAccessToken },

  { pattern: "/api/v1/openapi.json", module: openapi },

  { pattern: "/api/v1/proxy-media", module: proxyMedia },
  { pattern: "/api/v1/quota-policies", module: quotaPolicies },
  {
    pattern: "/api/v1/quota-policies/[scope]/[subjectId]",
    module: quotaPolicyRoute,
  },
  { pattern: "/api/v1/search", module: crossSpaceSearch },
  { pattern: "/api/v1/space-slugs/[slug]", module: spaceSlug },
  { pattern: "/api/v1/transcribe", module: transcribe },
  { pattern: "/api/v1/transcribe/on-device", module: transcribeOnDevice },
  {
    pattern: "/api/v1/transcribe/on-device/[asset]",
    module: transcribeOnDeviceAsset,
  },
  { pattern: "/api/v1/url-metadata", module: urlMetadata },
  { pattern: "/api/v1/users", module: users },
  { pattern: "/api/v1/users/me", module: usersMe },
  { pattern: "/api/v1/users/me/avatar", module: usersMeAvatar },
  { pattern: "/api/v1/users/me/invitations", module: usersInvitations },
  { pattern: "/api/v1/users/suggestions", module: usersSuggestions },
  { pattern: "/api/v1/users/[userId]/avatar", module: usersAvatar },
];
