import type { AIProvider } from "@vektorapp/agent";
import { invoke } from "#core/client.ts";
import { getAIProvider } from "#integrations/aiConfig.ts";
import { buildIntegrationApiUrl } from "#integrations/apiUrl.ts";
import {
  getOAuthProviderConfiguration,
  resolveIntegrationAccessToken,
} from "#integrations/oauthProviders.ts";
import type { SafeFetch } from "#utils/ssrf.ts";

export async function resolveUserAIProvider(
  safeFetch: SafeFetch,
  spaceId: string,
  userId: string,
): Promise<AIProvider> {
  const connections = await invoke(spaceId, "oauth.list", { userId });
  const selected = connections.find((connection) => connection.aiModel);
  if (!selected?.aiModel) return getAIProvider();

  const resolved = await getOAuthProviderConfiguration(spaceId, selected.provider);
  if (!resolved?.configured || !resolved.config.ai) {
    throw new Error(
      `${selected.provider} no longer provides AI models. Pick another model under Integrations.`,
    );
  }
  const providerConfig = resolved.config;
  const { ai } = resolved.config;

  return {
    provider: "integration",
    integration: selected.provider,
    format: ai.format,
    url: buildIntegrationApiUrl(providerConfig, ai.path).href,
    accessToken: async () => {
      const credential = await invoke(spaceId, "oauth.credential", {
        userId,
        provider: selected.provider,
      });
      if (!credential) throw new Error(`${selected.provider} is not connected`);
      return resolveIntegrationAccessToken(
        safeFetch,
        spaceId,
        credential,
        providerConfig,
      );
    },
    model: selected.aiModel,
  };
}
