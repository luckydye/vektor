import { config } from "#config";
import { invoke } from "#core/client.ts";
import type { SpaceStore } from "#db/client/store.ts";
import {
  type ExtensionManifest,
  type ExtensionRoute,
  type ExtensionRouteMenuItem,
  extractFile,
  extractManifest,
  type JobDefinition,
  type JobIOField,
} from "#extensions/manifest.ts";
import { getLocalExtension, getLocalExtensionPackage } from "#jobs/localJobs.ts";
import { appLogger } from "#observability/logger.ts";

export type {
  ExtensionManifest,
  ExtensionRoute,
  ExtensionRouteMenuItem,
  JobDefinition,
  JobIOField,
};
export { extractFile, extractManifest };

export type ExtensionSource = "upload" | "marketplace" | "system";

export interface Extension {
  id: string;
  manifest: ExtensionManifest;
  enabled: boolean;
  source: ExtensionSource;
  sourceRef: string | null;
  sourcePublisher: string | null;
  createdAt: Date;
  updatedAt: Date;
  createdBy: string;
}

export interface ExtensionManifestLoadError {
  id: string;
  error: string;
}

interface ExtensionQueryOptions {
  includeDisabled?: boolean;
}

type CoreExtension = Omit<Extension, "createdAt" | "updatedAt"> & {
  createdAt: number;
  updatedAt: number;
};

function toExtension(row: CoreExtension): Extension {
  return {
    ...row,
    createdAt: new Date(row.createdAt * 1000),
    updatedAt: new Date(row.updatedAt * 1000),
  };
}

export async function listExtensions(
  s: SpaceStore,
  options: ExtensionQueryOptions = {},
): Promise<Extension[]> {
  const { extensions } = await listExtensionsWithErrors(s, options);
  return extensions;
}

export async function listExtensionsWithErrors(
  s: SpaceStore,
  options: ExtensionQueryOptions = {},
): Promise<{ extensions: Extension[]; errors: ExtensionManifestLoadError[] }> {
  const result = await invoke<{
    extensions: CoreExtension[];
    errors: ExtensionManifestLoadError[];
  }>(s, "extensions.listWithErrors", {
    includeDisabled: options.includeDisabled ?? false,
  });

  const extensions = result.extensions.map(toExtension);
  const local = getLocalExtension(s.platform);
  if (local) extensions.push(local);

  return { extensions, errors: result.errors };
}

export async function getExtension(
  s: SpaceStore,
  extensionId: string,
  options: ExtensionQueryOptions = {},
): Promise<Extension | null> {
  const local = getLocalExtension(s.platform);
  if (local && extensionId === local.id) return local;
  const row = await invoke<CoreExtension | null>(s, "extensions.get", {
    id: extensionId,
    includeDisabled: options.includeDisabled ?? false,
  });
  return row ? toExtension(row) : null;
}

export async function getExtensionPackage(
  s: SpaceStore,
  extensionId: string,
): Promise<Buffer | null> {
  const local = getLocalExtension(s.platform);
  if (local && extensionId === local.id) return getLocalExtensionPackage(s.platform);
  const encoded = await invoke<string | null>(s, "extensions.package", {
    id: extensionId,
  });
  return encoded ? Buffer.from(encoded, "base64") : null;
}

export interface CreateExtensionOptions {
  source?: ExtensionSource;
  sourceRef?: string | null;
  sourcePublisher?: string | null;
}

export async function createExtension(
  s: SpaceStore,
  extensionId: string,
  packageBuffer: Buffer,
  userId: string,
  options: CreateExtensionOptions = {},
): Promise<Extension> {
  const local = getLocalExtension(s.platform);
  if (local && extensionId === local.id) {
    throw new Error(`Extension id '${extensionId}' is reserved`);
  }

  const created = await invoke<CoreExtension>(
    s,
    "extensions.create",
    {
      id: extensionId,
      package: packageBuffer.toString("base64"),
      source: options.source,
      sourceRef: options.sourceRef,
      sourcePublisher: options.sourcePublisher,
    },
    { userId },
  );
  return toExtension(created);
}

export async function updateExtension(
  s: SpaceStore,
  extensionId: string,
  packageBuffer: Buffer,
  options: CreateExtensionOptions = {},
): Promise<Extension | null> {
  const local = getLocalExtension(s.platform);
  if (local && extensionId === local.id) {
    throw new Error(`Extension id '${extensionId}' is reserved`);
  }

  const updated = await invoke<CoreExtension | null>(s, "extensions.update", {
    id: extensionId,
    package: packageBuffer.toString("base64"),
    source: options.source,
    sourceRef: options.sourceRef,
    sourcePublisher: options.sourcePublisher,
  });
  return updated ? toExtension(updated) : null;
}

export async function setExtensionEnabled(
  s: SpaceStore,
  extensionId: string,
  enabled: boolean,
): Promise<Extension | null> {
  const local = getLocalExtension(s.platform);
  if (local && extensionId === local.id) return null;
  const updated = await invoke<CoreExtension | null>(s, "extensions.setEnabled", {
    id: extensionId,
    enabled,
  });
  return updated ? toExtension(updated) : null;
}

export function safeExtractManifest(
  zipBuffer: Buffer,
  extensionIdForLog?: string,
): { manifest: ExtensionManifest | null; error?: string } {
  try {
    return { manifest: extractManifest(zipBuffer) };
  } catch (err) {
    const message = err instanceof Error ? err.message : "Invalid extension package";
    appLogger.warn(
      `Skipping invalid extension manifest${extensionIdForLog ? ` for '${extensionIdForLog}'` : ""}`,
      { error: err },
    );
    return { manifest: null, error: message };
  }
}

export async function deleteExtension(
  s: SpaceStore,
  extensionId: string,
): Promise<boolean> {
  return invoke<boolean>(s, "extensions.delete", { id: extensionId });
}

/**
 * Find an extension that handles a given route path
 */
export async function findExtensionForRoute(
  s: SpaceStore,
  routePath: string,
): Promise<{ extension: Extension; route: ExtensionRoute } | null> {
  const found = await invoke<{
    extension: CoreExtension;
    route: ExtensionRoute;
  } | null>(s, "extensions.findForRoute", { routePath });
  return found ? { ...found, extension: toExtension(found.extension) } : null;
}

export const ALL_EXTENSION_SOURCES: ExtensionSource[] = [
  "upload",
  "marketplace",
  "system",
];

/**
 * Returns the set of extension sources the server will accept, as configured
 * by the VEKTOR_EXTENSION_ALLOWED_SOURCES environment variable.
 * Defaults to all sources when the variable is unset.
 */
export function getExtensionSourcePolicy(): ExtensionSource[] {
  const raw = config().EXTENSION_ALLOWED_SOURCES;
  if (!raw) return [...ALL_EXTENSION_SOURCES];

  const parts = raw
    .split(",")
    .map((s) => s.trim())
    .filter((s): s is ExtensionSource => ["upload", "marketplace", "system"].includes(s));

  return parts.length > 0 ? parts : [...ALL_EXTENSION_SOURCES];
}
