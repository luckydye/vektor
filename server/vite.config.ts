import tailwindcss from "@tailwindcss/vite";
import solid from "vite-plugin-solid";
import { defineConfig } from "vite";
import pkg from "./package.json";
import { CLIENT_ENTRY } from "./src/web/pages.ts";

export default defineConfig({
  appType: "custom",
  publicDir: "public",

  plugins: [solid({ ssr: true, include: ["**/*.tsx", "**/*.jsx"] }), tailwindcss()],

  build: {
    rollupOptions: {
      external: [/\.node$/],
    },
  },

  optimizeDeps: {
    entries: [CLIENT_ENTRY],
  },

  resolve: {
    dedupe: ["@ironcalc/wasm", "solid-js"],
  },

  envPrefix: "VEKTOR_",
  define: {
    "import.meta.env.VEKTOR_VERSION": `"${pkg.version}"`,
  },
});
