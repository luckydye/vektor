import { resolve } from "node:path";

const packageRoot = resolve(import.meta.dirname, "..");

export default {
  root: import.meta.dirname,
  resolve: {
    alias: [
      { find: /^@vektorapp\/canvas$/, replacement: resolve(packageRoot, "src/index.ts") },
      { find: /^#canvas-lib\/(.*)$/, replacement: resolve(packageRoot, "src/$1") },
      { find: /^#canvas-assets\/(.*)$/, replacement: resolve(packageRoot, "assets/$1") },
    ],
  },
  build: {
    outDir: resolve(packageRoot, "dist-example"),
    emptyOutDir: true,
  },
};
