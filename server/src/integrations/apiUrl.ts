import type { OAuthProviderConfiguration } from "#integrations/oauthProviders.ts";
import { parseHttpUrl } from "#utils/ssrf.ts";

export class InvalidIntegrationUrlError extends Error {}

function getProviderBaseUrl(providerConfig: OAuthProviderConfiguration): URL {
  if (providerConfig.instanceUrl) {
    return parseHttpUrl(providerConfig.instanceUrl);
  }
  if (!providerConfig.userInfoUrl) {
    throw new InvalidIntegrationUrlError(
      `${providerConfig.id} declares neither an instance URL nor a userinfo URL to send requests to`,
    );
  }
  return parseHttpUrl(providerConfig.userInfoUrl);
}

export function buildIntegrationApiUrl(
  providerConfig: OAuthProviderConfiguration,
  rawPath: string,
): URL {
  const trimmed = rawPath.trim();
  if (!trimmed) {
    throw new InvalidIntegrationUrlError("path is required");
  }

  const base = getProviderBaseUrl(providerConfig);
  const apiBasePath = providerConfig.apiBasePath?.replace(/\/$/, "") || null;
  let resolved: URL;

  if (/^https?:\/\//i.test(trimmed)) {
    resolved = new URL(trimmed);
  } else {
    const stripped = trimmed.replace(/[\t\n\r]/g, "");
    const path = stripped.startsWith("/") ? stripped : `/${stripped}`;
    if (path[1] === "/" || path[1] === "\\") {
      throw new InvalidIntegrationUrlError("path must be a plain absolute path");
    }
    resolved = new URL(
      apiBasePath && !path.startsWith(`${apiBasePath}/`) && path !== apiBasePath
        ? `${apiBasePath}${path}`
        : path,
      base,
    );
  }

  if (resolved.origin !== base.origin) {
    throw new InvalidIntegrationUrlError(
      `${providerConfig.id} request URL must match configured origin`,
    );
  }

  if (
    apiBasePath &&
    resolved.pathname !== apiBasePath &&
    !resolved.pathname.startsWith(`${apiBasePath}/`)
  ) {
    throw new InvalidIntegrationUrlError(
      `${providerConfig.id} request URL must target ${apiBasePath}`,
    );
  }

  return resolved;
}
