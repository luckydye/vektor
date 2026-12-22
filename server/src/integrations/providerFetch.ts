import type { AgentFetch, AIProvider } from "@vektorapp/agent";
import { config } from "#config";
import {
  parseHttpUrl,
  resolvePublicUrl,
  type SafeFetch,
  type UrlValidator,
} from "#utils/ssrf.ts";

/** Private addresses are refused unless the instance opted in. */
export const resolveProviderUrl: UrlValidator = async (rawUrl) => {
  if (config().JOB_FETCH_ALLOW_PRIVATE !== "1") return await resolvePublicUrl(rawUrl);
  return { url: parseHttpUrl(rawUrl), addresses: [] };
};

const trustProviderUrl: UrlValidator = async (rawUrl) => ({
  url: parseHttpUrl(rawUrl),
  addresses: [],
});

/** How requests reach `provider`; only a configured address needs checking, the others are built in. */
export function providerFetch(fetch: SafeFetch, provider: AIProvider): AgentFetch {
  const configured =
    provider.provider === "ollama" || provider.provider === "integration";
  const validate = configured ? resolveProviderUrl : trustProviderUrl;
  return (url, init) => fetch(url, init, validate);
}
