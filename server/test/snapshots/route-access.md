| Route | Method | anonymous | outsider | viewer | editor | owner | notes |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `/.well-known/jwks.json` | GET | 200 | 200 | 200 | 200 | 200 | public — public keys that verify job tokens; no space data |
| `/.well-known/oauth-authorization-server` | GET | 200 | 200 | 200 | 200 | 200 | public — how MCP clients sign in on the website; no space data |
| `/.well-known/oauth-authorization-server/api/auth` | GET | 200 | 200 | 200 | 200 | 200 | public — the same document at the issuer's path; no space data |
| `/.well-known/oauth-protected-resource` | GET | 200 | 200 | 200 | 200 | 200 | public — how to authorize against the MCP endpoint; no space data |
| `/.well-known/oauth-protected-resource/api/mcp` | GET | 200 | 200 | 200 | 200 | 200 | public — the same document at the resource's path; no space data |
| `/.well-known/vektor` | GET | 200 | 200 | 200 | 200 | 200 | public — service discovery, no space data |
| `/.well-known/vektor` | OPTIONS | 204 | 204 | 204 | 204 | 204 | public — service discovery, no space data |
| `/[spaceSlug]/git/[repo]/[...gitPath]` | GET | 404 | 404 | 404 | 404 | 404 | no fixture for spaceSlug, repo, gitPath |
| `/[spaceSlug]/git/[repo]/[...gitPath]` | POST | 404 | 404 | 404 | 404 | 404 | no fixture for spaceSlug, repo, gitPath |
| `/api/auth/[...all]` | GET | 404 | 404 | 404 | 404 | 404 | public — better-auth: sign-in/sign-up must be reachable |
| `/api/auth/[...all]` | POST | 404 | 404 | 404 | 404 | 404 | public — better-auth: sign-in/sign-up must be reachable |
| `/api/mcp` | POST | 401 | 400 | 400 | 400 | 400 |  |
| `/api/v1/access-tokens` | GET | 401 | 200 | 200 | 200 | 200 | caller-scoped — the caller's own tokens, in the spaces it belongs to |
| `/api/v1/access-tokens` | POST | 401 | 400 | 400 | 400 | 400 | caller-scoped — the caller's own tokens, in the spaces it belongs to |
| `/api/v1/access-tokens/[tokenId]` | DELETE | 401 | 400 | 400 | 400 | 400 | caller-scoped — reaches only a token the caller issued |
| `/api/v1/access-tokens/[tokenId]` | PATCH | 401 | 400 | 400 | 400 | 400 | caller-scoped — reaches only a token the caller issued |
| `/api/v1/auth/cli` | GET | 401 | 400 | 400 | 400 | 400 | public — CLI pairing: authenticated by the one-time code it mints |
| `/api/v1/auth/cli` | POST | 401 | 400 | 400 | 400 | 400 | public — CLI pairing: authenticated by the one-time code it mints |
| `/api/v1/auth/cli/token` | POST | 400 | 400 | 400 | 400 | 400 | public — CLI pairing: authenticated by the one-time code |
| `/api/v1/chat/acp` | POST | 400 | 400 | 400 | 400 | 400 |  |
| `/api/v1/chat/completions` | POST | 400 | 400 | 400 | 400 | 400 |  |
| `/api/v1/marketplace/extensions` | GET | 401 | 200 | 200 | 200 | 200 | caller-scoped — the configured store catalogue; no space data |
| `/api/v1/marketplace/extensions/[extensionId]` | GET | 401 | 404 | 404 | 404 | 404 | caller-scoped — one store listing; no space data |
| `/api/v1/openapi.json` | GET | 200 | 200 | 200 | 200 | 200 | public — the instance's own API description: routes, never data — read before a client has credentials |
| `/api/v1/openapi.json` | OPTIONS | 204 | 204 | 204 | 204 | 204 | public — the instance's own API description: routes, never data — read before a client has credentials |
| `/api/v1/proxy-media` | GET | 401 | 400 | 400 | 400 | 400 |  |
| `/api/v1/repository/[token]/[...path]` | GET | 404 | 404 | 404 | 404 | 404 | no fixture for token |
| `/api/v1/search` | GET | 200 | 200 | 200 | 200 | 200 | caller-scoped — searches only the spaces the caller can read; empty without a session |
| `/api/v1/space-slugs/[slug]` | GET | 401 | 200 | 200 | 200 | 200 | caller-scoped — whether a slug is free; names no space |
| `/api/v1/spaces` | GET | 200 | 200 | 200 | 200 | 200 | caller-scoped — lists only spaces the caller belongs to |
| `/api/v1/spaces` | POST | 401 | 400 | 400 | 400 | 400 | caller-scoped — lists only spaces the caller belongs to |
| `/api/v1/spaces/[spaceId]` | DELETE | 401 | 403 | 403 | 403 | 200 |  |
| `/api/v1/spaces/[spaceId]` | GET | 401 | 403 | 200 | 200 | 200 |  |
| `/api/v1/spaces/[spaceId]` | PATCH | 401 | 403 | 403 | 403 | 200 |  |
| `/api/v1/spaces/[spaceId]/access-tokens` | GET | 401 | 403 | 403 | 200 | 200 |  |
| `/api/v1/spaces/[spaceId]/access-tokens` | POST | 401 | 403 | 403 | 403 | 400 |  |
| `/api/v1/spaces/[spaceId]/access-tokens/[tokenId]` | DELETE | 401 | 403 | 403 | 403 | 404 |  |
| `/api/v1/spaces/[spaceId]/access-tokens/[tokenId]` | GET | 401 | 403 | 403 | 404 | 404 |  |
| `/api/v1/spaces/[spaceId]/access-tokens/[tokenId]` | PATCH | 401 | 403 | 403 | 403 | 404 |  |
| `/api/v1/spaces/[spaceId]/agent-triggers` | GET | 401 | 403 | 403 | 200 | 200 |  |
| `/api/v1/spaces/[spaceId]/agent-triggers` | POST | 401 | 403 | 403 | 400 | 400 |  |
| `/api/v1/spaces/[spaceId]/agent-triggers/[triggerId]` | DELETE | 401 | 403 | 403 | 404 | 404 | no fixture for triggerId |
| `/api/v1/spaces/[spaceId]/audit-logs` | GET | 401 | 403 | 403 | 200 | 200 |  |
| `/api/v1/spaces/[spaceId]/available-runners` | GET | 400 | 400 | 400 | 400 | 400 |  |
| `/api/v1/spaces/[spaceId]/categories` | GET | 404 | 403 | 200 | 200 | 200 |  |
| `/api/v1/spaces/[spaceId]/categories` | POST | 401 | 403 | 403 | 400 | 400 |  |
| `/api/v1/spaces/[spaceId]/categories` | PUT | 401 | 403 | 403 | 400 | 400 |  |
| `/api/v1/spaces/[spaceId]/categories/[id]` | DELETE | 401 | 403 | 403 | 200 | 200 |  |
| `/api/v1/spaces/[spaceId]/categories/[id]` | GET | 404 | 403 | 200 | 200 | 200 |  |
| `/api/v1/spaces/[spaceId]/categories/[id]` | PUT | 401 | 403 | 403 | 400 | 400 |  |
| `/api/v1/spaces/[spaceId]/chat/sessions` | GET | 401 | 403 | 200 | 200 | 200 |  |
| `/api/v1/spaces/[spaceId]/chat/sessions` | POST | 401 | 403 | 403 | 400 | 400 |  |
| `/api/v1/spaces/[spaceId]/chat/sessions/[sessionId]` | DELETE | 401 | 403 | 404 | 404 | 404 |  |
| `/api/v1/spaces/[spaceId]/chat/sessions/[sessionId]` | GET | 401 | 403 | 404 | 404 | 404 |  |
| `/api/v1/spaces/[spaceId]/chat/sessions/[sessionId]` | PATCH | 401 | 403 | 404 | 404 | 404 |  |
| `/api/v1/spaces/[spaceId]/chat/sessions/[sessionId]/approvals` | POST | 401 | 403 | 404 | 404 | 404 |  |
| `/api/v1/spaces/[spaceId]/chat/sessions/[sessionId]/direct-message` | POST | 401 | 403 | 404 | 404 | 404 |  |
| `/api/v1/spaces/[spaceId]/chat/sessions/[sessionId]/events` | POST | 401 | 403 | 404 | 404 | 404 |  |
| `/api/v1/spaces/[spaceId]/chat/sessions/[sessionId]/messages` | GET | 401 | 403 | 404 | 404 | 404 |  |
| `/api/v1/spaces/[spaceId]/chat/sessions/[sessionId]/messages` | POST | 401 | 403 | 404 | 404 | 404 |  |
| `/api/v1/spaces/[spaceId]/chat/sessions/[sessionId]/read` | POST | 401 | 403 | 404 | 404 | 404 |  |
| `/api/v1/spaces/[spaceId]/chat/sessions/[sessionId]/revert` | POST | 401 | 403 | 404 | 404 | 404 |  |
| `/api/v1/spaces/[spaceId]/chat/sessions/[sessionId]/role-proposals` | POST | 401 | 403 | 404 | 404 | 404 |  |
| `/api/v1/spaces/[spaceId]/comments` | DELETE | 401 | 403 | 403 | 400 | 400 |  |
| `/api/v1/spaces/[spaceId]/comments` | GET | 404 | 403 | 200 | 200 | 200 |  |
| `/api/v1/spaces/[spaceId]/comments` | PATCH | 401 | 403 | 403 | 400 | 400 |  |
| `/api/v1/spaces/[spaceId]/comments` | POST | 401 | 403 | 403 | 400 | 400 |  |
| `/api/v1/spaces/[spaceId]/documents` | GET | 404 | 403 | 200 | 200 | 200 |  |
| `/api/v1/spaces/[spaceId]/documents` | POST | 401 | 403 | 403 | 400 | 400 |  |
| `/api/v1/spaces/[spaceId]/documents/[documentId]` | DELETE | 401 | 403 | 403 | 200 | 200 |  |
| `/api/v1/spaces/[spaceId]/documents/[documentId]` | GET | 404 | 403 | 200 | 200 | 200 |  |
| `/api/v1/spaces/[spaceId]/documents/[documentId]` | PATCH | 401 | 403 | 403 | 400 | 400 |  |
| `/api/v1/spaces/[spaceId]/documents/[documentId]` | POST | 401 | 403 | 403 | 400 | 400 |  |
| `/api/v1/spaces/[spaceId]/documents/[documentId]` | PUT | 401 | 403 | 403 | 400 | 400 |  |
| `/api/v1/spaces/[spaceId]/documents/[documentId]/access` | GET | 401 | 403 | 403 | 200 | 200 |  |
| `/api/v1/spaces/[spaceId]/documents/[documentId]/breadcrumbs` | GET | 404 | 403 | 200 | 200 | 200 |  |
| `/api/v1/spaces/[spaceId]/documents/[documentId]/canvas` | GET | 401 | 403 | 400 | 400 | 400 |  |
| `/api/v1/spaces/[spaceId]/documents/[documentId]/canvas` | POST | 401 | 403 | 400 | 400 | 400 |  |
| `/api/v1/spaces/[spaceId]/documents/[documentId]/canvas/lines` | POST | 401 | 403 | 403 | 400 | 400 |  |
| `/api/v1/spaces/[spaceId]/documents/[documentId]/canvas/render` | GET | 401 | 403 | 400 | 400 | 400 |  |
| `/api/v1/spaces/[spaceId]/documents/[documentId]/columns/rename` | POST | 404 | 403 | 403 | 404 | 404 |  |
| `/api/v1/spaces/[spaceId]/documents/[documentId]/comments/stop` | POST | 401 | 403 | 400 | 400 | 400 |  |
| `/api/v1/spaces/[spaceId]/documents/[documentId]/contributors` | GET | 401 | 403 | 200 | 200 | 200 |  |
| `/api/v1/spaces/[spaceId]/documents/[documentId]/diff` | GET | 404 | 403 | 403 | 404 | 404 |  |
| `/api/v1/spaces/[spaceId]/documents/[documentId]/edit` | POST | 401 | 403 | 403 | 400 | 400 |  |
| `/api/v1/spaces/[spaceId]/documents/[documentId]/git` | GET | 401 | 403 | 404 | 404 | 404 |  |
| `/api/v1/spaces/[spaceId]/documents/[documentId]/git` | POST | 401 | 403 | 403 | 404 | 404 |  |
| `/api/v1/spaces/[spaceId]/documents/[documentId]/revisions` | GET | 401 | 403 | 403 | 200 | 200 |  |
| `/api/v1/spaces/[spaceId]/documents/[documentId]/revisions` | POST | 401 | 403 | 403 | 400 | 400 |  |
| `/api/v1/spaces/[spaceId]/extension-drafts` | GET | 401 | 403 | 403 | 200 | 200 |  |
| `/api/v1/spaces/[spaceId]/extension-drafts` | POST | 401 | 403 | 403 | 400 | 400 |  |
| `/api/v1/spaces/[spaceId]/extension-drafts/[extensionId]` | DELETE | 401 | 403 | 403 | 404 | 404 |  |
| `/api/v1/spaces/[spaceId]/extension-drafts/[extensionId]` | GET | 401 | 403 | 403 | 404 | 404 |  |
| `/api/v1/spaces/[spaceId]/extension-drafts/[extensionId]` | POST | 401 | 403 | 403 | 403 | 400 |  |
| `/api/v1/spaces/[spaceId]/extensions` | GET | 401 | 403 | 200 | 200 | 200 |  |
| `/api/v1/spaces/[spaceId]/extensions` | POST | 401 | 403 | 403 | 403 | 400 |  |
| `/api/v1/spaces/[spaceId]/extensions/[extensionId]` | DELETE | 401 | 403 | 403 | 403 | 404 |  |
| `/api/v1/spaces/[spaceId]/extensions/[extensionId]` | GET | 401 | 403 | 404 | 404 | 404 |  |
| `/api/v1/spaces/[spaceId]/extensions/[extensionId]` | PATCH | 401 | 403 | 403 | 403 | 400 |  |
| `/api/v1/spaces/[spaceId]/extensions/[extensionId]/app` | GET | 401 | 403 | 404 | 404 | 404 |  |
| `/api/v1/spaces/[spaceId]/extensions/[extensionId]/assets/[...path]` | GET | 401 | 403 | 404 | 404 | 404 |  |
| `/api/v1/spaces/[spaceId]/extensions/[extensionId]/package` | GET | 401 | 403 | 403 | 403 | 404 |  |
| `/api/v1/spaces/[spaceId]/extensions/[extensionId]/versions` | GET | 401 | 403 | 403 | 403 | 200 |  |
| `/api/v1/spaces/[spaceId]/extensions/[extensionId]/versions` | POST | 401 | 403 | 403 | 403 | 400 |  |
| `/api/v1/spaces/[spaceId]/extensions/install` | POST | 401 | 403 | 403 | 403 | 400 |  |
| `/api/v1/spaces/[spaceId]/integrations` | GET | 401 | 403 | 200 | 200 | 200 |  |
| `/api/v1/spaces/[spaceId]/integrations/[provider]` | DELETE | 401 | 403 | 200 | 200 | 200 |  |
| `/api/v1/spaces/[spaceId]/integrations/[provider]` | GET | 401 | 403 | 400 | 400 | 400 |  |
| `/api/v1/spaces/[spaceId]/integrations/[provider]` | PATCH | 401 | 403 | 400 | 400 | 400 |  |
| `/api/v1/spaces/[spaceId]/integrations/[provider]/callback` | GET | 401 | 403 | 302 | 302 | 302 |  |
| `/api/v1/spaces/[spaceId]/integrations/[provider]/connect` | POST | 401 | 403 | 400 | 400 | 400 |  |
| `/api/v1/spaces/[spaceId]/integrations/[provider]/proxy` | POST | 401 | 403 | 400 | 400 | 400 |  |
| `/api/v1/spaces/[spaceId]/integrations/[provider]/start` | GET | 302 | 403 | 400 | 400 | 400 |  |
| `/api/v1/spaces/[spaceId]/invitations` | GET | 401 | 403 | 403 | 403 | 200 |  |
| `/api/v1/spaces/[spaceId]/invitations` | POST | 401 | 403 | 403 | 403 | 400 |  |
| `/api/v1/spaces/[spaceId]/invitations/[invitationId]` | DELETE | 401 | 404 | 404 | 404 | 404 |  |
| `/api/v1/spaces/[spaceId]/invitations/[invitationId]` | POST | 401 | 404 | 404 | 404 | 404 |  |
| `/api/v1/spaces/[spaceId]/jobs/blobs/[blobId]` | GET | 401 | 403 | 404 | 404 | 404 | no fixture for blobId |
| `/api/v1/spaces/[spaceId]/jobs/run` | POST | 401 | 403 | 403 | 400 | 400 |  |
| `/api/v1/spaces/[spaceId]/leave` | POST | 401 | 403 | 200 | 200 | 404 |  |
| `/api/v1/spaces/[spaceId]/members` | GET | 401 | 403 | 200 | 200 | 200 |  |
| `/api/v1/spaces/[spaceId]/notification-preference` | GET | 401 | 403 | 200 | 200 | 200 |  |
| `/api/v1/spaces/[spaceId]/notification-preference` | PATCH | 401 | 403 | 400 | 400 | 400 |  |
| `/api/v1/spaces/[spaceId]/permissions` | GET | 401 | 403 | 403 | 200 | 200 |  |
| `/api/v1/spaces/[spaceId]/permissions` | POST | 401 | 403 | 403 | 403 | 200 |  |
| `/api/v1/spaces/[spaceId]/permissions/me` | GET | 401 | 403 | 200 | 200 | 200 |  |
| `/api/v1/spaces/[spaceId]/properties` | GET | 404 | 403 | 200 | 200 | 200 |  |
| `/api/v1/spaces/[spaceId]/properties/values` | GET | 404 | 403 | 400 | 400 | 400 |  |
| `/api/v1/spaces/[spaceId]/runners` | GET | 401 | 403 | 403 | 403 | 200 |  |
| `/api/v1/spaces/[spaceId]/runners` | POST | 401 | 403 | 403 | 403 | 400 |  |
| `/api/v1/spaces/[spaceId]/runners/[runnerId]` | DELETE | 401 | 403 | 403 | 403 | 404 | no fixture for runnerId |
| `/api/v1/spaces/[spaceId]/runners/[runnerId]/describe` | POST | 401 | 403 | 403 | 403 | 404 | no fixture for runnerId |
| `/api/v1/spaces/[spaceId]/runs/[runId]/call` | POST | 401 | 401 | 401 | 401 | 401 |  |
| `/api/v1/spaces/[spaceId]/search` | GET | 404 | 403 | 200 | 200 | 200 |  |
| `/api/v1/spaces/[spaceId]/search/rebuild` | POST | 401 | 403 | 403 | 403 | 200 |  |
| `/api/v1/spaces/[spaceId]/secrets` | GET | 401 | 403 | 403 | 403 | 200 |  |
| `/api/v1/spaces/[spaceId]/secrets` | POST | 401 | 403 | 403 | 403 | 400 |  |
| `/api/v1/spaces/[spaceId]/secrets/[name]` | DELETE | 401 | 403 | 403 | 403 | 404 |  |
| `/api/v1/spaces/[spaceId]/secrets/[name]` | GET | 401 | 403 | 403 | 403 | 404 |  |
| `/api/v1/spaces/[spaceId]/secrets/[name]` | HEAD | 401 | 403 | 403 | 403 | 404 |  |
| `/api/v1/spaces/[spaceId]/secrets/[name]` | PUT | 401 | 403 | 403 | 403 | 400 |  |
| `/api/v1/spaces/[spaceId]/series` | GET | 401 | 403 | 200 | 200 | 200 |  |
| `/api/v1/spaces/[spaceId]/series` | POST | 401 | 403 | 403 | 201 | 201 |  |
| `/api/v1/spaces/[spaceId]/series/[name]` | DELETE | 401 | 403 | 403 | 404 | 404 |  |
| `/api/v1/spaces/[spaceId]/series/[name]` | GET | 401 | 403 | 404 | 404 | 404 |  |
| `/api/v1/spaces/[spaceId]/series/[name]` | PATCH | 401 | 403 | 403 | 404 | 404 |  |
| `/api/v1/spaces/[spaceId]/series/[name]/points` | GET | 401 | 403 | 404 | 404 | 404 |  |
| `/api/v1/spaces/[spaceId]/series/[name]/points` | POST | 401 | 403 | 403 | 404 | 404 |  |
| `/api/v1/spaces/[spaceId]/series/[name]/query` | POST | 401 | 403 | 404 | 404 | 404 |  |
| `/api/v1/spaces/[spaceId]/settings/ai-limit` | GET | 401 | 403 | 403 | 403 | 200 |  |
| `/api/v1/spaces/[spaceId]/settings/ai-limit` | PUT | 401 | 403 | 403 | 403 | 400 |  |
| `/api/v1/spaces/[spaceId]/shares` | GET | 401 | 403 | 403 | 403 | 200 |  |
| `/api/v1/spaces/[spaceId]/shares` | POST | 401 | 403 | 403 | 400 | 400 |  |
| `/api/v1/spaces/[spaceId]/shares/[linkId]` | DELETE | 401 | 403 | 403 | 404 | 404 | no fixture for linkId |
| `/api/v1/spaces/[spaceId]/uploads` | GET | 404 | 403 | 200 | 200 | 200 |  |
| `/api/v1/spaces/[spaceId]/uploads` | POST | 404 | 403 | 403 | 200 | 200 |  |
| `/api/v1/spaces/[spaceId]/uploads/[...path]` | DELETE | 401 | 403 | 403 | 204 | 204 |  |
| `/api/v1/spaces/[spaceId]/uploads/[...path]` | GET | 404 | 403 | 404 | 404 | 404 |  |
| `/api/v1/spaces/[spaceId]/workflows/runs` | GET | 401 | 403 | 200 | 200 | 200 |  |
| `/api/v1/spaces/[spaceId]/workflows/runs` | POST | 401 | 403 | 403 | 400 | 400 |  |
| `/api/v1/spaces/[spaceId]/workflows/runs/[runId]` | DELETE | 401 | 403 | 403 | 404 | 404 |  |
| `/api/v1/spaces/[spaceId]/workflows/runs/[runId]` | GET | 401 | 403 | 404 | 404 | 404 |  |
| `/api/v1/spaces/[spaceId]/workflows/runs/[runId]` | POST | 401 | 403 | 403 | 404 | 404 |  |
| `/api/v1/spaces/[spaceId]/workflows/schedules` | GET | 401 | 403 | 403 | 200 | 200 |  |
| `/api/v1/spaces/[spaceId]/workflows/schedules` | POST | 401 | 403 | 403 | 400 | 400 |  |
| `/api/v1/spaces/[spaceId]/workflows/schedules/[scheduleId]` | DELETE | 401 | 403 | 403 | 404 | 404 |  |
| `/api/v1/spaces/[spaceId]/workflows/schedules/[scheduleId]` | GET | 401 | 403 | 403 | 404 | 404 |  |
| `/api/v1/spaces/[spaceId]/workflows/schedules/[scheduleId]` | PATCH | 401 | 403 | 403 | 404 | 404 |  |
| `/api/v1/transcribe` | POST | 401 | 503 | 503 | 503 | 503 | caller-scoped — transcribes the recording in the request; no space data |
| `/api/v1/transcribe/on-device` | GET | 401 | 200 | 200 | 200 | 200 | caller-scoped — describes the instance's speech model; no space data |
| `/api/v1/transcribe/on-device/[asset]` | GET | 401 | 404 | 404 | 404 | 404 | caller-scoped — the speech model's files; no space data; no fixture for asset |
| `/api/v1/url-metadata` | GET | 401 | 400 | 400 | 400 | 400 |  |
| `/api/v1/users` | GET | 401 | 403 | 200 | 200 | 200 |  |
| `/api/v1/users/me` | GET | 401 | 200 | 200 | 200 | 200 | caller-scoped — the caller's own profile |
| `/api/v1/users/me/invitations` | GET | 401 | 200 | 200 | 200 | 200 | caller-scoped — invitations addressed to the caller |
| `/api/v1/users/suggestions` | GET | 401 | 200 | 200 | 200 | 200 | caller-scoped — invite suggestions from the caller's own groups |
