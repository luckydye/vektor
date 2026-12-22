import { basename } from "node:path";
import type { Extension } from "#core/types.ts";
import type { ExtensionManifest, JobDefinition } from "#extensions/manifest.ts";
import type { LocalExtensionProvider } from "#extensions/store.ts";
import { kebabToTitle } from "#utils/utils.ts";
import { createZipBuffer, type ZipEntry } from "#utils/zip.ts";

const EXTENSION_ID = "local-jobs";

interface LocalJobFile {
  name: string;
  data: Buffer;
}

type LocalPackage = { extension: Extension; packageBuffer: Buffer };

function build(files: LocalJobFile[]): LocalPackage | null {
  if (files.length === 0) return null;

  const jobs: JobDefinition[] = files.map(({ name }) => {
    const id = basename(name, ".mjs");
    return { id, name: kebabToTitle(id), entry: `jobs/${name}` };
  });

  const manifest: ExtensionManifest = {
    id: EXTENSION_ID,
    name: "Local Jobs",
    version: "1.0.0",
    entries: {},
    jobs,
  };

  const zipEntries: ZipEntry[] = [
    { name: "manifest.json", data: Buffer.from(JSON.stringify(manifest)) },
    ...files.map(({ name, data }) => ({ name: `jobs/${name}`, data })),
  ];

  const packageBuffer = createZipBuffer(zipEntries);
  const now = new Date();

  return {
    extension: {
      id: EXTENSION_ID,
      manifest,
      enabled: true,
      source: "system" as const,
      sourceRef: null,
      sourcePublisher: null,
      createdAt: now,
      updatedAt: now,
      createdBy: "system",
    },
    packageBuffer,
  };
}

/** Offers the job files next to the server as an extension; they are read once, when first asked for. */
export function localJobsExtension(
  readFiles: () => LocalJobFile[],
): LocalExtensionProvider {
  let built: LocalPackage | null | undefined;
  const load = () => {
    if (built === undefined) built = build(readFiles());
    return built;
  };
  return {
    getExtension: () => load()?.extension ?? null,
    getPackage: () => load()?.packageBuffer ?? null,
  };
}
