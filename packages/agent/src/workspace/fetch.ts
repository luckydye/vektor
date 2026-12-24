import type { SecureFetch } from "just-bash";
import type { AgentFetch } from "#agent-lib/types.ts";
import { outsideShellGuard } from "#agent-lib/workspace/shellGuard.ts";

export const shellFetch =
  (fetch: AgentFetch): SecureFetch =>
  (url, options = {}) =>
    outsideShellGuard(async () => {
      const response = await fetch(url, {
        method: options.method ?? "GET",
        headers: options.headers,
        body: options.body,
        redirect: options.followRedirects === false ? "manual" : "follow",
        signal: options.timeoutMs ? AbortSignal.timeout(options.timeoutMs) : undefined,
      });
      return {
        status: response.status,
        statusText: response.statusText,
        headers: Object.fromEntries(response.headers),
        body: new Uint8Array(await response.arrayBuffer()),
        url: response.url || url,
      };
    });
