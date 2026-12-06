import { escapeHtml } from "#utils/html.ts";
import { createServer, type ViteDevServer } from "vite";
import { resolve } from "node:path";
import { CLIENT_ENTRY, GLOBAL_STYLES } from "./pages.ts";
import type { WebRuntimeSource } from "./runtime.ts";

export interface DevWeb {
  source: WebRuntimeSource;
  middleware: ViteDevServer["middlewares"];
  stop(): Promise<void>;
}

export async function startDevWeb(): Promise<DevWeb> {
  const vite = await createServer({
    root: "./",
    logLevel: "error",
    server: {
      middlewareMode: true,
      allowedHosts: true,
      cors: {
        origin: "*",
        methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
        allowedHeaders: ["Authorization", "Content-Type"],
        maxAge: 86400,
      },
    },
  });

  return {
    middleware: vite.middlewares,
    stop: () => vite.close(),
    source: {
      dev: true,
      async renderPage(name, props) {
        const module = (await vite.ssrLoadModule(
          "/src/web/render.tsx",
        )) as typeof import("./render.tsx");
        return module.renderPage(name, props);
      },
      assetTags: async () => {
        const styles = await vite.environments.client.transformRequest(
          `/${GLOBAL_STYLES}?direct`,
        );
        return [
          styles
            ? `<style type="text/css" data-vite-dev-id="${escapeHtml(resolve(GLOBAL_STYLES))}">${styles.code}</style>`
            : "",
          `<script type="module" src="/@vite/client"></script>`,
          `<script type="module" src="/${CLIENT_ENTRY}"></script>`,
        ].join("\n    ");
      },
    },
  };
}
