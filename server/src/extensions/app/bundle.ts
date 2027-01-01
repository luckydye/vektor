import { createHash } from "node:crypto";
import { type ExtensionView, extractManifest } from "#extensions/manifest.ts";
import { unzipExtensionPackage } from "#extensions/packageCache.ts";
import type { ExtensionPermission } from "#extensions/permissions.ts";

/** Everything the sandboxed frame needs to run an app. */
export interface AppBundle {
  id: string;
  name: string;
  version: string;
  /** SHA-256 of the package the bundle was read from. */
  digest: string;
  entry: string;
  permissions: ExtensionPermission[];
  views: ExtensionView[];
  /** JavaScript by its path in the package, which is also its import specifier. */
  modules: Record<string, string>;
  styles: string;
}

/** Null when the package is no sandboxed app. */
export function readAppBundle(packageBuffer: Buffer): AppBundle | null {
  const manifest = extractManifest(packageBuffer);
  const entry = manifest.entries.app;
  if (!entry) return null;

  const modules: Record<string, string> = {};
  const styles: string[] = [];
  for (const [path, data] of Object.entries(unzipExtensionPackage(packageBuffer))) {
    if (!path.startsWith("app/")) continue;
    if (path.endsWith(".js")) modules[path] = Buffer.from(data).toString("utf-8");
    if (path.endsWith(".css")) styles.push(Buffer.from(data).toString("utf-8"));
  }

  return {
    id: manifest.id,
    name: manifest.name,
    version: manifest.version,
    digest: createHash("sha256").update(packageBuffer).digest("hex"),
    entry,
    permissions: manifest.permissions ?? [],
    views: manifest.views ?? [],
    modules,
    styles: styles.join("\n"),
  };
}
