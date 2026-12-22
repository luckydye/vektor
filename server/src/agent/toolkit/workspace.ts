export interface ToolWorkspace {
  /** Write bytes under a workspace-relative path; returns the path to reference. */
  writeFile(path: string, bytes: Buffer): Promise<string>;
}

export function toolWorkspace(
  fs: {
    resolvePath(base: string, path: string): string;
    mkdir(path: string, options?: { recursive?: boolean }): Promise<void>;
    writeFile(path: string, content: Uint8Array): Promise<void>;
  },
  getCwd: () => string,
): ToolWorkspace {
  return {
    writeFile: async (path, bytes) => {
      const target = fs.resolvePath(getCwd(), path);
      const directory = target.slice(0, target.lastIndexOf("/"));
      if (directory) {
        await fs.mkdir(directory, { recursive: true });
      }
      await fs.writeFile(target, bytes);
      return target;
    },
  };
}
