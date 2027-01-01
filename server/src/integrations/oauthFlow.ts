import { createHash, randomBytes } from "node:crypto";
import { badRequestResponse } from "#api/http.ts";
import { config } from "#config";
import { invoke } from "#core/client.ts";
import {
  buildOAuthAuthorizationUrl,
  getOAuthClientId,
  getOAuthProviderConfiguration,
  getOAuthRedirectUri,
  listOAuthProviderDefinitions,
  resolveOAuthProviderConfiguration,
} from "#integrations/oauthProviders.ts";
import { toBase64Url } from "#utils/url.ts";

/** Returns the provider's page to send the person to. */
export async function startOAuthFlow(options: {
  spaceId: string;
  provider: string;
  userId: string;
  redirectTo: string | null;
}): Promise<string> {
  const { spaceId, provider, userId, redirectTo } = options;
  const configured = await getOAuthProviderConfiguration(spaceId, provider);
  if (!configured) throw badRequestResponse("Unsupported integration provider");
  if (!configured.configured) {
    throw badRequestResponse(
      `Provider is not configured: missing ${configured.missing.join(", ")}`,
    );
  }
  const providerConfig = configured.config;
  const state = toBase64Url(randomBytes(24));
  const codeVerifier = toBase64Url(randomBytes(48));
  const existing = await invoke(spaceId, "oauth.get", { userId, provider });
  await invoke(spaceId, "oauth.createState", {
    userId,
    provider,
    state,
    codeVerifier,
    redirectTo,
    instanceUrl: providerConfig.instanceUrl,
  });
  return buildOAuthAuthorizationUrl({
    providerConfig,
    clientId: getOAuthClientId(providerConfig, existing),
    state,
    codeChallenge: toBase64Url(createHash("sha256").update(codeVerifier).digest()),
    redirectUri: getOAuthRedirectUri(spaceId, providerConfig),
  });
}

/** A link that starts connecting an account for whoever opens it, once they are signed in to Vektor. */
export function connectUrl(spaceId: string, provider: string): string {
  return `${config().SITE_URL}/api/v1/spaces/${spaceId}/integrations/${encodeURIComponent(provider)}/start`;
}

/** The integrations a link can connect; one whose redirect is pasted back needs the settings page. */
export async function listConnectOffers(spaceId: string, connected: string[]) {
  const definitions = await listOAuthProviderDefinitions(spaceId);
  return definitions
    .filter(
      (definition) =>
        !definition.integration.oauth.redirectUri &&
        !connected.includes(definition.integration.id) &&
        resolveOAuthProviderConfiguration(definition).configured,
    )
    .map(({ integration: { id, label } }) => ({
      provider: id,
      label,
      url: connectUrl(spaceId, id),
    }));
}
