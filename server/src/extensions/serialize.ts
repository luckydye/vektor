import type { Extension, ExtensionDraft, ExtensionVersion } from "#core/types.ts";

export function serializeExtension(ext: Extension) {
  return {
    id: ext.id,
    name: ext.manifest.name,
    version: ext.manifest.version,
    description: ext.manifest.description,
    enabled: ext.enabled,
    source: ext.source,
    sourceRef: ext.sourceRef,
    sourcePublisher: ext.sourcePublisher,
    entries: ext.manifest.entries,
    permissions: ext.manifest.permissions,
    routes: ext.manifest.routes,
    uiComponents: ext.manifest.uiComponents,
    jobs: ext.manifest.jobs,
    createdAt: ext.createdAt.toISOString(),
    updatedAt: ext.updatedAt.toISOString(),
    createdBy: ext.createdBy,
  };
}

export function serializeExtensionDraft(draft: ExtensionDraft) {
  return {
    id: draft.id,
    name: draft.manifest.name,
    version: draft.manifest.version,
    description: draft.manifest.description,
    updatedAt: draft.updatedAt.toISOString(),
    createdBy: draft.createdBy,
  };
}

export function serializeExtensionVersion(version: ExtensionVersion) {
  return {
    id: version.id,
    version: version.manifest.version,
    source: version.source,
    replacedAt: version.replacedAt.toISOString(),
  };
}
