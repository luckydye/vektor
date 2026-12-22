import type { AIProvider } from "@vektorapp/agent";
import { invoke } from "#core/client.ts";
import { getAIProvider } from "#integrations/aiConfig.ts";
import { buildIntegrationApiUrl } from "#integrations/apiUrl.ts";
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
  const connections = await invoke(store, "oauth.list", { userId });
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
      const credential = await invoke(store, "oauth.credential", {
        userId,
        provider: selected.provider,
      });
      if (!credential) throw new Error(`${selected.provider} is not connected`);
      return resolveIntegrationAccessToken(platform, spaceId, credential, providerConfig);
    },
    model: selected.aiModel,
  };
}
