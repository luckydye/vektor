import type { AIProvider } from "#api/provider/types.ts";
import { buildIntegrationApiUrl } from "#api/routes/spaces/integration-proxy.ts";

import { getAIProvider } from "#db/space/aiConfig.ts";
import {
  getOAuthIntegrationCredentialForUser,
  listOAuthIntegrationsForUser,
} from "#db/space/oauthIntegrations.ts";
import {
  getOAuthProviderConfiguration,
  resolveIntegrationAccessToken,
} from "#integrations/oauthProviders.ts";
import type { Platform } from "#platform/platform.ts";

export async function resolveUserAIProvider(
  platform: Platform,
  spaceId: string,
  userId: string,
): Promise<AIProvider> {
  const store = { platform, spaceId };
  const connections = await listOAuthIntegrationsForUser(store, userId);
  const selected = connections.find((connection) => connection.aiModel);
  if (!selected?.aiModel) return getAIProvider();

  const resolved = await getOAuthProviderConfiguration(
    platform,
    spaceId,
    selected.provider,
  );
  if (!resolved?.configured || !resolved.config.ai) {
    throw new Error(
      `${selected.provider} no longer provides AI models. Pick another model under Integrations.`,
    );
  }
  const providerConfig = resolved.config;

  return {
    provider: "integration",
    integration: selected.provider,
    format: providerConfig.ai.format,
    url: buildIntegrationApiUrl(providerConfig, providerConfig.ai.path).href,
    accessToken: async () => {
      const credential = await getOAuthIntegrationCredentialForUser(
        store,
        userId,
        selected.provider,
      );
      if (!credential) throw new Error(`${selected.provider} is not connected`);
      return resolveIntegrationAccessToken(platform, spaceId, credential, providerConfig);
    },
    model: selected.aiModel,
  };
}

export async function resolveLinkedAIProvider(
  platform: Platform,
  spaces: Array<{ id: string; linkedUserId: string | null }>,
): Promise<AIProvider | null> {
  for (const space of spaces) {
    if (!space.linkedUserId) continue;
    const provider = await resolveUserAIProvider(platform, space.id, space.linkedUserId);
    if (provider.provider === "integration") return provider;
  }
  return null;
}
