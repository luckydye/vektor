import { readFile } from "node:fs/promises";
import solid from "vite-plugin-solid";
import { defineConfig } from "vitest/config";
import { viteAliases } from "./test/helpers/subpathImports.ts";

const alias = viteAliases();

const dedupe = ["@ironcalc/wasm", "solid-js"];

function textImports() {
  return {
    name: "vektor:text-imports",
    enforce: "pre",
    async load(id: string) {
      const file = id.split("?")[0];
      if (!/\.(txt|md)$|\/extensions\/app\/runtime\.js$/.test(file)) return null;
      return `export default ${JSON.stringify(await readFile(file, "utf8"))};`;
    },
  };
}

export default defineConfig({
  test: {
    restoreMocks: true,
    globals: false,
    projects: [
      {
        plugins: [solid({ include: ["**/*.tsx", "**/*.jsx"] })],
        resolve: { alias, dedupe },
        test: {
          name: "frontend",
          environment: "happy-dom",
          environmentOptions: {
            happyDOM: { settings: { navigation: { disableChildFrameNavigation: true } } },
          },
          setupFiles: ["./test/frontend/env.ts", "./test/frontend/setup.ts"],
          include: ["test/**/*.vitest.{ts,tsx}"],
          restoreMocks: true,
        },
      },
      {
        plugins: [textImports()],
        resolve: { alias, dedupe },
        test: {
          name: "server",
          environment: "node",
          include: ["test/**/*.spec.ts"],
          exclude: ["**/node_modules/**"],
          setupFiles: ["./test/setup.ts"],
          restoreMocks: true,
          unstubGlobals: true,
          fileParallelism: false,
          isolate: false,
          globalSetup: ["./test/helpers/dataDir.ts"],
        },
      },
    ],
  },
});
