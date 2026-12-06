import { createHash } from "node:crypto";
import { marketplaceOrigin } from "#config";
import { EXTENSION_ID_PATTERN } from "#extensions/manifest.ts";
import { MAX_PACKAGE_ARCHIVE_BYTES } from "#extensions/packageCache.ts";
import { appLogger } from "#observability/logger.ts";
import {
  parseHttpUrl,
  type SafeFetch,
  SsrfError,
  type ValidatedUrl,
} from "#utils/ssrf.ts";

const REGISTRY_BASE_PATH = "/api/extensions/v1";

const PACKAGE_TOO_LARGE = `Extension package exceeds the maximum size of ${MAX_PACKAGE_ARCHIVE_BYTES / 1024 / 1024}MB`;

const METADATA_TIMEOUT_MS = 10_000;
const PACKAGE_TIMEOUT_MS = 60_000;

const CATALOGUE_TTL_MS = 5 * 60 * 1000;

export class RegistryError extends Error {
  constructor(
    message: string,
    readonly status = 502,
  ) {
    super(message);
    this.name = "RegistryError";
  }
}

export interface RegistryCapabilities {
  views: boolean;
  jobs: boolean;
  integrations: boolean;
}

export interface RegistryExtensionSummary {
  id: string;
  name: string;
  description?: string;
  version: string;
  publisher: string;
  categories: string[];
  keywords: string[];
  icon?: string;
  homepage?: string;
  repository?: string;
  license?: string;
  capabilities: RegistryCapabilities;
  downloadUrl: string;
  size: number;
  sha256: string;
  publishedAt: string;
  detailUrl: string;
}

export interface RegistryExtensionVersion {
  version: string;
  downloadUrl: string;
  size: number;
  sha256: string;
  publishedAt: string;
  manifest: {
    routes: Array<{ path: string; title?: string; description?: string }>;
    jobs: Array<{ id: string; name?: string }>;
    integrations: Array<{ id: string; label?: string; description?: string }>;
  };
}

export interface RegistryExtensionDetail extends RegistryExtensionSummary {
  latest: string;
  about: string | null;
  screenshots: string[];
  versions: RegistryExtensionVersion[];
}

export interface RegistryIndex {
  schemaVersion: number;
  generatedAt: string;
  extensions: RegistryExtensionSummary[];
}

export function registryBaseUrl(): string | null {
  return marketplaceOrigin();
}

function requireRegistry(): string {
  const base = registryBaseUrl();
  if (!base) {
    throw new RegistryError("No extension store is configured on this server", 404);
  }
  return base;
}

function resolveRegistryUrl(url: string, origin: string): string {
  try {
    return new URL(url, origin).toString();
  } catch {
    throw new RegistryError("Extension store returned an unusable URL");
  }
}

function isCanonicalVariant(candidate: URL, origin: URL): boolean {
  if (candidate.protocol === "http:" && origin.protocol === "https:") return false;
  if (candidate.port !== origin.port) return false;

  const bare = (host: string) => host.replace(/^www\./, "");
  return bare(candidate.hostname) === bare(origin.hostname);
}

function sameOriginValidator(origin: string) {
  const pinned = new URL(origin);
  return async (url: string): Promise<ValidatedUrl> => {
    const parsed = parseHttpUrl(url);
    if (parsed.origin !== origin && !isCanonicalVariant(parsed, pinned)) {
      throw new SsrfError(
        `Extension store URL must stay on ${origin}, got ${parsed.origin}`,
      );
    }
    return { url: parsed, addresses: [] };
  };
}

async function registryFetch(
  fetch: SafeFetch,
  url: string,
  timeoutMs: number,
): Promise<Response> {
  const origin = requireRegistry();

  let response: Response;
  try {
    response = await fetch(
      url,
      {
        method: "GET",
        headers: { Accept: "application/json, application/zip" },
        signal: AbortSignal.timeout(timeoutMs),
        redirect: "follow",
      },
      sameOriginValidator(origin),
    );
  } catch (error) {
    if (error instanceof SsrfError) throw new RegistryError(error.message, 502);
    appLogger.warn("Extension store request failed", { url, error });
    throw new RegistryError("Could not reach the extension store");
  }

  if (response.status === 404) {
    await response.body?.cancel().catch(() => {});
    throw new RegistryError("Not found in the extension store", 404);
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new RegistryError(`Extension store returned ${response.status}`);
  }

  return response;
}

async function registryJson<T>(fetch: SafeFetch, path: string): Promise<T> {
  const response = await registryFetch(
    fetch,
    `${requireRegistry()}${path}`,
    METADATA_TIMEOUT_MS,
  );
  try {
    return (await response.json()) as T;
  } catch {
    throw new RegistryError("Extension store returned malformed JSON");
  }
}

let catalogueCache: { value: RegistryIndex; expiresAt: number; origin: string } | null =
  null;

export async function fetchRegistryIndex(
  fetch: SafeFetch,
  options: { force?: boolean } = {},
): Promise<RegistryIndex> {
  const origin = requireRegistry();
  const now = Date.now();

  if (
    !options.force &&
    catalogueCache &&
    catalogueCache.origin === origin &&
    catalogueCache.expiresAt > now
  ) {
    return catalogueCache.value;
  }

  const index = await registryJson<RegistryIndex>(
    fetch,
    `${REGISTRY_BASE_PATH}/index.json`,
  );
  if (!Array.isArray(index?.extensions)) {
    throw new RegistryError("Extension store returned an unexpected catalogue");
  }

  catalogueCache = { value: index, expiresAt: now + CATALOGUE_TTL_MS, origin };
  return index;
}

export function absolutizeListing<T extends { icon?: string; screenshots?: string[] }>(
  listing: T,
): T {
  const origin = registryBaseUrl();
  if (!origin) return listing;

  const toAbsolute = (url: string) => {
    try {
      return new URL(url, origin).toString();
    } catch {
      return url;
    }
  };

  return {
    ...listing,
    icon: listing.icon ? toAbsolute(listing.icon) : listing.icon,
    screenshots: listing.screenshots?.map(toAbsolute),
  };
}

export async function fetchRegistryExtension(
  fetch: SafeFetch,
  extensionId: string,
): Promise<RegistryExtensionDetail> {
  if (!EXTENSION_ID_PATTERN.test(extensionId)) {
    throw new RegistryError("Invalid extension id", 400);
  }

  const detail = await registryJson<RegistryExtensionDetail>(
    fetch,
    `${REGISTRY_BASE_PATH}/${extensionId}.json`,
  );
  if (detail?.id !== extensionId || !Array.isArray(detail.versions)) {
    throw new RegistryError("Extension store returned an unexpected response");
  }
  return detail;
}

export interface ResolvedRegistryPackage {
  detail: RegistryExtensionDetail;
  version: RegistryExtensionVersion;
  buffer: Buffer;
}

export async function downloadRegistryPackage(
  fetch: SafeFetch,
  extensionId: string,
  requestedVersion?: string,
): Promise<ResolvedRegistryPackage> {
  const detail = await fetchRegistryExtension(fetch, extensionId);

  const version = requestedVersion
    ? detail.versions.find((candidate) => candidate.version === requestedVersion)
    : (detail.versions.find((candidate) => candidate.version === detail.latest) ??
      detail.versions[0]);

  if (!version) {
    throw new RegistryError(
      requestedVersion
        ? `Version ${requestedVersion} of '${extensionId}' is not in the extension store`
        : `'${extensionId}' has no published versions`,
      404,
    );
  }

  if (version.size > MAX_PACKAGE_ARCHIVE_BYTES) {
    throw new RegistryError(PACKAGE_TOO_LARGE, 400);
  }

  const response = await registryFetch(
    fetch,
    resolveRegistryUrl(version.downloadUrl, requireRegistry()),
    PACKAGE_TIMEOUT_MS,
  );
  const buffer = await readCapped(response, MAX_PACKAGE_ARCHIVE_BYTES);

  const digest = createHash("sha256").update(buffer).digest("hex");
  if (digest !== version.sha256) {
    appLogger.error("Extension store package failed checksum verification", {
      extensionId,
      version: version.version,
      expected: version.sha256,
      actual: digest,
    });
    throw new RegistryError(
      "Extension package did not match the checksum published by the store",
    );
  }

  return { detail, version, buffer };
}

async function readCapped(response: Response, limit: number): Promise<Buffer> {
  const declared = Number(response.headers.get("content-length") ?? "0");
  if (declared > limit) {
    await response.body?.cancel().catch(() => {});
    throw new RegistryError(PACKAGE_TOO_LARGE, 400);
  }

  const reader = response.body?.getReader();
  if (!reader) throw new RegistryError("Extension store returned an empty package");

  const chunks: Uint8Array[] = [];
  let total = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => {});
      throw new RegistryError(PACKAGE_TOO_LARGE, 400);
    }
    chunks.push(value);
  }

  return Buffer.concat(chunks);
}
