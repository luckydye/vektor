import { PAGE_META, type PageName } from "./pages.ts";
import type { PageProps, RenderedPage } from "./render.tsx";
import { renderDocument } from "./shell.ts";

export interface WebRuntimeSource {
  renderPage<N extends PageName>(name: N, props: PageProps[N]): Promise<RenderedPage>;
  assetTags(page: PageName): string | Promise<string>;
  dev: boolean;
}

interface PageContext {
  lang: string;
  title: string;
  publicEnv: App.PublicEnv;
  brandColor?: string;
  spaceId?: string;
  sidebarWidth?: number;
  entered?: boolean;
}

export interface WebRuntime {
  html<N extends PageName>(
    name: N,
    props: PageProps[N],
    context: PageContext,
    init?: ResponseInit,
  ): Promise<Response>;
}

export function createWebRuntime(source: WebRuntimeSource): WebRuntime {
  return {
    async html(name, props, context, init) {
      const page = PAGE_META[name];
      const rendered = await source.renderPage(name, props);
      const document = renderDocument({
        ...context,
        variant: page.variant,
        body: rendered.html,
        hydrationScript: rendered.hydrationScript,
        assetTags: await source.assetTags(name),
        page: name,
        pageProps: page.hydrate ? props : undefined,
        dev: source.dev,
      });
      const headers = new Headers(init?.headers);
      headers.set("Content-Type", "text/html; charset=utf-8");
      return new Response(document, { ...init, headers });
    },
  };
}
