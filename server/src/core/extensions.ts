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
import type { Platform } from "#platform/platform.ts";

export interface LocalExtensionProvider {
  getExtension(platform: Platform): Extension | null;
  getPackage(platform: Platform): Buffer | null;
}

let localExtensionProvider: LocalExtensionProvider | undefined;

export function setLocalExtensionProvider(provider: LocalExtensionProvider): void {
  localExtensionProvider = provider;
}

function getLocalExtension(platform: Platform): Extension | null {
  return localExtensionProvider?.getExtension(platform) ?? null;
}

function getLocalExtensionPackage(platform: Platform): Buffer | null {
  return localExtensionProvider?.getPackage(platform) ?? null;
}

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
  const result = await invoke(s, "extensions.listWithErrors", {
    includeDisabled: options.includeDisabled ?? false,
  });

  const { extensions, errors } = result;
  const local = getLocalExtension(s.platform);
  if (local) extensions.push(local);

  return { extensions, errors };
}

export async function getExtension(
  s: SpaceStore,
  extensionId: string,
  options: ExtensionQueryOptions = {},
): Promise<Extension | null> {
  const local = getLocalExtension(s.platform);
  if (local && extensionId === local.id) return local;
  return invoke(s, "extensions.get", {
    id: extensionId,
    includeDisabled: options.includeDisabled ?? false,
  });
}

export async function getExtensionPackage(
  s: SpaceStore,
  extensionId: string,
): Promise<Buffer | null> {
  const local = getLocalExtension(s.platform);
  if (local && extensionId === local.id) return getLocalExtensionPackage(s.platform);
  return invoke(s, "extensions.package", { id: extensionId });
}

interface CreateExtensionOptions {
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

  return invoke(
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

  return invoke(s, "extensions.update", {
    id: extensionId,
    package: packageBuffer.toString("base64"),
    source: options.source,
    sourceRef: options.sourceRef,
    sourcePublisher: options.sourcePublisher,
  });
}

export async function setExtensionEnabled(
  s: SpaceStore,
  extensionId: string,
  enabled: boolean,
): Promise<Extension | null> {
  const local = getLocalExtension(s.platform);
  if (local && extensionId === local.id) return null;
  return invoke(s, "extensions.setEnabled", {
    id: extensionId,
    enabled,
  });
}

const ALL_EXTENSION_SOURCES: ExtensionSource[] = ["upload", "marketplace", "system"];

export function getExtensionSourcePolicy(): ExtensionSource[] {
  const raw = config().EXTENSION_ALLOWED_SOURCES;
  if (!raw) return [...ALL_EXTENSION_SOURCES];

  const parts = raw
    .split(",")
    .map((s) => s.trim())
    .filter((s): s is ExtensionSource => ["upload", "marketplace", "system"].includes(s));

  return parts.length > 0 ? parts : [...ALL_EXTENSION_SOURCES];
}
