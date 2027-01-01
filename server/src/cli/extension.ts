import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { extractManifest } from "#extensions/manifest.ts";
import { MAX_PACKAGE_BYTES } from "#extensions/packageCache.ts";
import { appScaffoldFiles } from "#extensions/scaffold.ts";
import { kebabToTitle } from "#utils/utils.ts";
import { createZipBuffer, unzipSync, type ZipEntry } from "#utils/zip.ts";

const EXTENSIONS_DIR = "extensions";

function validateExtensionId(id: string): void {
  if (!/^[a-z0-9-]+$/.test(id)) {
    throw new Error("Extension ID must be lowercase alphanumeric with hyphens only");
  }
  if (id.startsWith("-") || id.endsWith("-")) {
    throw new Error("Extension ID cannot start or end with a hyphen");
  }
}

function resolveExtension(extensionId: string | undefined): { id: string; dir: string } {
  if (extensionId) {
    validateExtensionId(extensionId);
    return { id: extensionId, dir: join(EXTENSIONS_DIR, extensionId) };
  }

  const cwd = process.cwd();
  const manifestPath = join(cwd, "manifest.json");
  if (!existsSync(manifestPath)) {
    throw new Error(
      "No extension ID provided and current directory doesn't contain a manifest.json",
    );
  }
  const id = basename(cwd);
  validateExtensionId(id);
  return { id, dir: cwd };
}

function createManifest(id: string, name: string): string {
  return JSON.stringify(
    {
      id,
      name,
      version: "1.0.0",
      description: `${name} extension`,
      entries: { frontend: "dist/main.js", view: "dist/view.js" },
      views: [{ id, title: name, menuItem: { title: name } }],
    },
    null,
    2,
  );
}

function createViewTs(id: string, name: string): string {
  return `import type { ExtensionContext } from "../../../types.ts";

export function activate(ctx: ExtensionContext): void {
  ctx.views.register("${id}", async (container) => {
    container.innerHTML = \`<div class="p-6"><h1 class="text-size-display font-bold">${name}</h1></div>\`;
  });
}

export function deactivate(ctx: ExtensionContext): void {
  ctx.views.unregister("${id}");
}
`;
}

function createPackageJson(id: string): string {
  return JSON.stringify(
    {
      name: `@vektorapp-ext/${id}`,
      version: "1.0.0",
      type: "module",
      scripts: {
        build: "bun build src/view.ts --outdir dist --format esm --target browser",
      },
    },
    null,
    2,
  );
}

export function commandCreate(extensionId: string): void {
  validateExtensionId(extensionId);
  const extensionName = kebabToTitle(extensionId);
  const extensionDir = join(EXTENSIONS_DIR, extensionId);

  if (existsSync(extensionDir)) {
    throw new Error(`Extension '${extensionId}' already exists at ${extensionDir}`);
  }

  mkdirSync(join(extensionDir, "src"), { recursive: true });
  writeFileSync(
    join(extensionDir, "manifest.json"),
    createManifest(extensionId, extensionName),
  );
  writeFileSync(
    join(extensionDir, "src", "view.ts"),
    createViewTs(extensionId, extensionName),
  );
  writeFileSync(join(extensionDir, "package.json"), createPackageJson(extensionId));

  console.log(`Created ${extensionDir}`);
}

/** The app folder `init` scaffolds: `./<id>` where the command runs, like the agent's. */
function appDir(appId: string): string {
  return join(process.cwd(), appId);
}

export function commandInit(appId: string): void {
  validateExtensionId(appId);
  const directory = appDir(appId);
  if (existsSync(directory)) {
    throw new Error(`'${appId}' already exists at ${directory}`);
  }

  const files = appScaffoldFiles(appId);
  mkdirSync(join(directory, "app"), { recursive: true });
  for (const [path, content] of Object.entries(files)) {
    writeFileSync(join(directory, path), content);
  }
  for (const path of Object.keys(files)) {
    console.log(`Created ${appId}/${path}`);
  }
}

/** Fetches an installed extension's package — or its draft's — and unpacks it into `./<id>`. */
export async function commandPull(
  extensionId: string,
  draft: boolean,
  host: string,
  spaceId: string,
  token: string,
): Promise<void> {
  validateExtensionId(extensionId);
  const directory = appDir(extensionId);
  if (existsSync(directory)) {
    throw new Error(`'${extensionId}' already exists at ${directory}`);
  }

  const query = draft ? "?draft=true" : "";
  const url = `${host.replace(/\/$/, "")}/api/v1/spaces/${spaceId}/extensions/${extensionId}/package${query}`;
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/zip" },
  });
  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(
      `Pull failed: ${response.status} ${response.statusText}${body ? `\n${body}` : ""}`,
    );
  }

  const files = Object.entries(
    unzipSync(new Uint8Array(await response.arrayBuffer()), {
      maxTotalBytes: MAX_PACKAGE_BYTES,
    }),
  )
    .filter(([name]) => !name.endsWith("/"))
    .map(([name, data]) => ({ name, data, path: join(directory, name) }));
  for (const { name, path } of files) {
    if (!path.startsWith(`${directory}/`)) {
      throw new Error(`The package holds a file outside of itself: ${name}`);
    }
  }
  for (const { path, data } of files) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, data);
  }
  for (const { name } of files) {
    console.log(`${extensionId}/${name}`);
  }
}

/** Zips an app folder and saves it as the space's draft for review. */
export async function commandDraft(
  directory: string | undefined,
  host: string,
  spaceId: string,
  token: string,
): Promise<void> {
  const appDirectory = directory ?? process.cwd();
  if (!existsSync(appDirectory)) {
    throw new Error(`No app directory at ${appDirectory}`);
  }

  const zipEntries: ZipEntry[] = [];
  const scanDir = (dir: string, prefix: string): void => {
    for (const entry of readdirSync(dir)) {
      if (entry.startsWith(".") || entry === "node_modules" || entry.endsWith(".zip")) {
        continue;
      }
      const fullPath = join(dir, entry);
      const entryName = prefix ? `${prefix}/${entry}` : entry;
      if (statSync(fullPath).isDirectory()) scanDir(fullPath, entryName);
      else zipEntries.push({ name: entryName, data: readFileSync(fullPath) });
    }
  };
  scanDir(appDirectory, "");

  const zip = createZipBuffer(zipEntries);
  const { id } = extractManifest(zip);

  const url = `${host.replace(/\/$/, "")}/api/v1/spaces/${spaceId}/extension-drafts`;
  const form = new FormData();
  form.set(
    "file",
    new Blob([new Uint8Array(zip)], { type: "application/zip" }),
    `${id}.zip`,
  );
  const response = await fetch(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, Origin: new URL(url).origin },
    body: form,
  });
  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(
      `Draft failed: ${response.status} ${response.statusText}${body ? `\n${body}` : ""}`,
    );
  }

  const result = (await response.json()) as Record<string, unknown>;
  console.log(JSON.stringify(result, null, 2));
}

export async function commandPackage(extensionId: string | undefined): Promise<void> {
  const { id, dir: extensionDir } = resolveExtension(extensionId);

  if (!existsSync(extensionDir)) {
    throw new Error(`Extension '${id}' not found at ${extensionDir}`);
  }

  const manifestPath = join(extensionDir, "manifest.json");
  if (!existsSync(manifestPath)) {
    throw new Error(`manifest.json not found in ${extensionDir}`);
  }

  const manifest = JSON.parse(readFileSync(manifestPath, "utf-8"));
  const [major, minor, patch] = manifest.version.split(".").map(Number);
  manifest.version = `${major}.${minor}.${patch + 1}`;
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  console.log(`Version bumped to ${manifest.version}`);

  // A sandboxed app ships its source; everything else is built into dist/.
  const codeName = manifest.entries?.app ? "app" : "dist";
  const codeDir = join(extensionDir, codeName);
  if (codeName === "dist" && existsSync(join(extensionDir, "package.json"))) {
    if (existsSync(codeDir)) rmSync(codeDir, { recursive: true });
    const buildResult = Bun.spawnSync(["bun", "run", "build"], {
      cwd: extensionDir,
      stdio: ["inherit", "inherit", "inherit"],
    });
    if (buildResult.exitCode !== 0) throw new Error("Build failed");
  }

  const zipPath = join(extensionDir, `${id}.zip`);
  const zipEntries: ZipEntry[] = [
    { name: "manifest.json", data: readFileSync(manifestPath) },
  ];

  const scanDir = (dir: string, prefix: string): void => {
    for (const entry of readdirSync(dir)) {
      const fullPath = join(dir, entry);
      const entryName = `${prefix}/${entry}`;
      if (statSync(fullPath).isDirectory()) scanDir(fullPath, entryName);
      else zipEntries.push({ name: entryName, data: readFileSync(fullPath) });
    }
  };

  if (existsSync(codeDir)) scanDir(codeDir, codeName);

  for (const entry of readdirSync(extensionDir)) {
    const fullPath = join(extensionDir, entry);
    if (
      entry === "manifest.json" ||
      entry === codeName ||
      entry === "src" ||
      entry === "node_modules" ||
      entry === `${id}.zip` ||
      entry.startsWith(".")
    )
      continue;
    if (statSync(fullPath).isFile()) {
      zipEntries.push({ name: entry, data: readFileSync(fullPath) });
    }
  }

  const zipBuffer = createZipBuffer(zipEntries);
  extractManifest(zipBuffer);
  await Bun.write(zipPath, zipBuffer);
  console.log(`Package created: ${zipPath}`);
}

export async function commandInstall(
  extensionId: string,
  wikiUrl: string,
  spaceId: string,
  token: string,
  version?: string,
): Promise<void> {
  validateExtensionId(extensionId);

  const url = `${wikiUrl.replace(/\/$/, "")}/api/v1/spaces/${spaceId}/extensions/install`;
  const response = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Origin: new URL(url).origin,
    },
    body: JSON.stringify({ extensionId, version }),
  });

  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(
      `Install failed: ${response.status} ${response.statusText}${body ? `\n${body}` : ""}`,
    );
  }

  const result = (await response.json()) as {
    id: string;
    name: string;
    version: string;
    sourcePublisher: string | null;
  };
  console.log(
    `Installed: ${result.name} v${result.version} (${result.id})` +
      (result.sourcePublisher ? ` from ${result.sourcePublisher}` : ""),
  );
}

export async function commandUpload(
  extensionId: string | undefined,
  wikiUrl: string,
  spaceId: string,
  token: string,
): Promise<void> {
  const { id, dir: extensionDir } = resolveExtension(extensionId);
  const zipPath = join(extensionDir, `${id}.zip`);

  if (!existsSync(zipPath)) {
    throw new Error(
      `Package not found at ${zipPath} — run 'extension package ${id}' first`,
    );
  }

  const url = `${wikiUrl.replace(/\/$/, "")}/api/v1/spaces/${spaceId}/extensions`;
  console.log(`Uploading ${id}.zip to ${url}...`);

  const zipData = readFileSync(zipPath);
  const form = new FormData();
  form.append("file", new Blob([zipData], { type: "application/zip" }), `${id}.zip`);

  const origin = new URL(url).origin;
  const response = await fetch(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, Origin: origin },
    body: form,
  });

  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(
      `Upload failed: ${response.status} ${response.statusText}${body ? `\n${body}` : ""}`,
    );
  }

  const result = (await response.json()) as { id: string; name: string; version: string };
  console.log(`Uploaded: ${result.name} v${result.version} (${result.id})`);
}
