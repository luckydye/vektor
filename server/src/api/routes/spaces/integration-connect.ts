import { createHash, randomBytes } from "node:crypto";
import { verifyAccess } from "#acl/guards.ts";
import { Permission, ResourceType } from "#acl/permissions.ts";
import {
  badRequestResponse,
  jsonResponse,
  parseJsonBodyOrEmpty,
  requireParam,
  requireUser,
  withApiErrorHandling,
} from "#api/http.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";
import { invoke } from "#core/client.ts";

import {
  buildOAuthAuthorizationUrl,
  getOAuthClientId,
  getOAuthProviderConfiguration,
  getOAuthRedirectUri,
} from "#integrations/oauthProviders.ts";
import { normalizeRedirectPath, toBase64Url } from "#utils/url.ts";

function createOAuthState(): string {
  return toBase64Url(randomBytes(24));
}

function createPkceCodeVerifier(): string {
  return toBase64Url(randomBytes(48));
}

function createPkceCodeChallenge(codeVerifier: string): string {
  return toBase64Url(createHash("sha256").update(codeVerifier).digest());
}

/**
 * Begin connecting an integration
 *
 * Answers with the provider's authorization URL to send the user to.
 *
 * @tag Integrations
 * @body?
 */
export const POST: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const user = requireUser(context);
    const spaceId = requireParam(context.var.params, "spaceId");
    const providerParam = requireParam(context.var.params, "provider");

    await verifyAccess(
      context.var.platform,
      spaceId,
      { type: ResourceType.SPACE, id: spaceId },
      user.id,
      Permission.VIEWER,
    );

    const body = await parseJsonBodyOrEmpty<{ redirectTo?: string }>(context.req.raw);
    const redirectTo = normalizeRedirectPath(
      typeof body.redirectTo === "string" ? body.redirectTo : null,
    );

    const configured = await getOAuthProviderConfiguration(
      context.var.platform,
      spaceId,
      providerParam,
    );
    if (!configured) {
      throw badRequestResponse("Unsupported integration provider");
    }
    if (!configured.configured) {
      throw badRequestResponse(
        `Provider is not configured: missing ${configured.missing.join(", ")}`,
      );
    }
    const state = createOAuthState();
    const codeVerifier = createPkceCodeVerifier();
    const codeChallenge = createPkceCodeChallenge(codeVerifier);
    const redirectUri = getOAuthRedirectUri(spaceId, configured.config);

    const store = { platform: context.var.platform, spaceId };
    const existing = await invoke(store, "oauth.get", {
      userId: user.id,
      provider: providerParam,
    });
    await invoke(store, "oauth.createState", {
      userId: user.id,
      provider: providerParam,
      state,
      codeVerifier,
      redirectTo,
      instanceUrl: configured.config.instanceUrl,
    });

    const authorizeUrl = buildOAuthAuthorizationUrl({
      providerConfig: configured.config,
      clientId: getOAuthClientId(configured.config, existing),
      state,
      codeChallenge,
      redirectUri,
    });

    return jsonResponse({ authorizeUrl });
  }, "Failed to start integration OAuth flow");
