import { promisify } from "node:util";
import { gunzipSync, gzip as gzipCallback } from "node:zlib";
import type { Bash } from "just-bash";

type SnapshotEntry = { path: string; mode: number; mtime: number } & (
  | { type: "file"; contentBase64: string }
  | { type: "directory" }
  | { type: "symlink"; target: string }
);

type SnapshotState = {
  version: 1;
  cwd: string;
  env: Record<string, string>;
  entries: SnapshotEntry[];
};

const gzip = promisify(gzipCallback);

/** The paths worth keeping: the home and the current directory, with the directories leading there. */
function snapshotPaths(bash: Bash): string[] {
  const roots = [bash.getEnv().HOME, bash.getCwd()]
    .filter((path): path is string => typeof path === "string" && path.startsWith("/"))
    .map((path) => (path.length > 1 ? path.replace(/\/+$/, "") : path));
  return bash.fs
    .getAllPaths()
    .sort()
    .filter((path) =>
      roots.some(
        (root) =>
          root === "/" ||
          path === root ||
          path.startsWith(`${root}/`) ||
          root.startsWith(`${path}/`),
      ),
    );
}

/** Differs whenever a snapshot would, without reading any file. */
export async function fingerprint(bash: Bash): Promise<string> {
  const entries: unknown[] = [];
  for (const path of snapshotPaths(bash)) {
    const stat = await bash.fs.lstat(path);
    const kind = stat.isSymbolicLink ? "l" : stat.isDirectory ? "d" : "f";
    entries.push([path, kind, stat.size, stat.mtime.getTime(), stat.mode]);
  }
  return JSON.stringify([bash.getCwd(), bash.getEnv(), entries]);
}

export async function captureSnapshot(bash: Bash): Promise<Uint8Array> {
  const entries: SnapshotEntry[] = [];
  for (const path of snapshotPaths(bash)) {
    const stat = await bash.fs.lstat(path);
    const common = { path, mode: stat.mode, mtime: stat.mtime.getTime() };
    if (stat.isSymbolicLink) {
      entries.push({ ...common, type: "symlink", target: await bash.fs.readlink(path) });
    } else if (stat.isDirectory) {
      entries.push({ ...common, type: "directory" });
    } else {
      const content = Buffer.from(await bash.fs.readFileBuffer(path));
      entries.push({
        ...common,
        type: "file",
        contentBase64: content.toString("base64"),
      });
    }
  }
  const state: SnapshotState = {
    version: 1,
    cwd: bash.getCwd(),
    env: bash.getEnv(),
    entries,
  };
  return await gzip(JSON.stringify(state));
}

const MAX_SNAPSHOT_BYTES = 64 * 1024 * 1024;

export function parseSnapshot(snapshot: Uint8Array): SnapshotState {
  const state = JSON.parse(
    gunzipSync(snapshot, { maxOutputLength: MAX_SNAPSHOT_BYTES }).toString("utf-8"),
  ) as SnapshotState;
  if (state.version !== 1) {
    throw new Error(`Unknown workspace snapshot version ${state.version}`);
  }
  return state;
}

export async function restoreFiles(bash: Bash, state: SnapshotState): Promise<void> {
  const entries = [...state.entries].sort((a, b) => a.path.localeCompare(b.path));
  for (const entry of entries) {
    if (entry.type === "directory") {
      await bash.fs.mkdir(entry.path, { recursive: true });
    } else if (entry.type === "symlink") {
      await bash.fs.symlink(entry.target, entry.path);
    } else {
      const content = Buffer.from(entry.contentBase64, "base64");
      await bash.fs.writeFile(entry.path, content, "binary");
    }
    await bash.fs.chmod(entry.path, entry.mode);
    await bash.fs.utimes(entry.path, new Date(entry.mtime), new Date(entry.mtime));
  }
}
