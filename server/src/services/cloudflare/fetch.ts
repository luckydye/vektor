import { parsePublicUrl, type SafeFetch, safeFetch } from "#utils/ssrf.ts";

/** Workers cannot reach private networks, so a host needs no lookup before it is called. */
export const workerFetch: SafeFetch = (
  url,
  init,
  validate = async (raw) => ({ url: parsePublicUrl(raw), addresses: [] }),
) => safeFetch((target, request) => fetch(target.url, request), url, init, validate);
