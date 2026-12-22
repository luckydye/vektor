import { config } from "#config";
import { invoke } from "#core/client.ts";
import type {
  Extension,
  ExtensionManifestLoadError,
  ExtensionSource,
} from "#core/types.ts";

export interface LocalExtensionProvider {
  getExtension(): Extension | null;
  getPackage(): Buffer | null;
}

let localExtensionProvider: LocalExtensionProvider | undefined;

export function setLocalExtensionProvider(provider: LocalExtensionProvider): void {
  localExtensionProvider = provider;
}

function getLocalExtension(): Extension | null {
  return localExtensionProvider?.getExtension() ?? null;
}

function getLocalExtensionPackage(): Buffer | null {
  return localExtensionProvider?.getPackage() ?? null;
}

interface ExtensionQueryOptions {
  includeDisabled?: boolean;
}

export async function listExtensions(
  spaceId: string,
  options: ExtensionQueryOptions = {},
): Promise<Extension[]> {
  const { extensions } = await listExtensionsWithErrors(spaceId, options);
  return extensions;
}

export async function listExtensionsWithErrors(
  spaceId: string,
  options: ExtensionQueryOptions = {},
): Promise<{ extensions: Extension[]; errors: ExtensionManifestLoadError[] }> {
  const result = await invoke(spaceId, "extensions.listWithErrors", {
    includeDisabled: options.includeDisabled ?? false,
  });

  const { extensions, errors } = result;
  const local = getLocalExtension();
  if (local) extensions.push(local);

  return { extensions, errors };
}

export async function getExtension(
  spaceId: string,
  extensionId: string,
  options: ExtensionQueryOptions = {},
): Promise<Extension | null> {
  const local = getLocalExtension();
  if (local && extensionId === local.id) return local;
  return invoke(spaceId, "extensions.get", {
    id: extensionId,
    includeDisabled: options.includeDisabled ?? false,
  });
}

export async function getExtensionPackage(
  spaceId: string,
  extensionId: string,
): Promise<Buffer | null> {
  const local = getLocalExtension();
  if (local && extensionId === local.id) return getLocalExtensionPackage();
  return invoke(spaceId, "extensions.package", { id: extensionId });
}

interface CreateExtensionOptions {
  source?: ExtensionSource;
  sourceRef?: string | null;
  sourcePublisher?: string | null;
}

export async function createExtension(
  spaceId: string,
  extensionId: string,
  packageBuffer: Buffer,
  userId: string,
  options: CreateExtensionOptions = {},
): Promise<Extension> {
  const local = getLocalExtension();
  if (local && extensionId === local.id) {
    throw new Error(`Extension id '${extensionId}' is reserved`);
  }

  return invoke(
    spaceId,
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
  spaceId: string,
  extensionId: string,
  packageBuffer: Buffer,
  options: CreateExtensionOptions = {},
): Promise<Extension | null> {
  const local = getLocalExtension();
  if (local && extensionId === local.id) {
    throw new Error(`Extension id '${extensionId}' is reserved`);
  }

  return invoke(spaceId, "extensions.update", {
    id: extensionId,
    package: packageBuffer.toString("base64"),
    source: options.source,
    sourceRef: options.sourceRef,
    sourcePublisher: options.sourcePublisher,
  });
}

export async function setExtensionEnabled(
  spaceId: string,
  extensionId: string,
  enabled: boolean,
): Promise<Extension | null> {
  const local = getLocalExtension();
  if (local && extensionId === local.id) return null;
  return invoke(spaceId, "extensions.setEnabled", {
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
