import { build } from "vite";
import { CLIENT_ENTRY } from "../src/web/pages.ts";

await build({
  logLevel: "info",
  build: {
    outDir: "dist/client",
    emptyOutDir: true,
    manifest: true,
    rollupOptions: { input: [CLIENT_ENTRY] },
  },
});

await build({
  logLevel: "info",
  build: {
    ssr: "src/web/render.tsx",
    outDir: "dist/server",
    emptyOutDir: true,
    copyPublicDir: false,
    rollupOptions: { output: { entryFileNames: "render.js" } },
  },
});
