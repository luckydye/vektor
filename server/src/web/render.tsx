import { type Component, Suspense } from "solid-js";
import { generateHydrationScript, NoHydration, renderToStringAsync } from "solid-js/web";
import { ConsentPage, type ConsentPageProps } from "./pages/ConsentPage.tsx";
import { CreateSpacePage, type CreateSpacePageProps } from "./pages/CreateSpacePage.tsx";
import {
  DesktopLoginPage,
  type DesktopLoginPageProps,
} from "./pages/DesktopLoginPage.tsx";
import {
  DocsIndexPage,
  type DocsIndexPageProps,
  DocsMarkdownPage,
  type DocsMarkdownPageProps,
} from "./pages/DocsPages.tsx";
import { IssuerLoginPage, type IssuerLoginPageProps } from "./pages/IssuerLoginPage.tsx";
import { LoginPage, type LoginPageProps } from "./pages/LoginPage.tsx";
import { NotFoundPage, type NotFoundPageProps } from "./pages/NotFoundPage.tsx";
import { SharePage, type SharePageProps } from "./pages/SharePage.tsx";
import { SpacePage, type SpacePageProps } from "./pages/SpacePage.tsx";
import { SpacesPage, type SpacesPageProps } from "./pages/SpacesPage.tsx";
import { PAGE_META, type PageName } from "./pages.ts";

export interface PageProps {
  login: LoginPageProps;
  issuerLogin: IssuerLoginPageProps;
  desktopLogin: DesktopLoginPageProps;
  consent: ConsentPageProps;
  spaces: SpacesPageProps;
  createSpace: CreateSpacePageProps;
  space: SpacePageProps;
  notFound: NotFoundPageProps;
  share: SharePageProps;
  docsIndex: DocsIndexPageProps;
  docsMarkdown: DocsMarkdownPageProps;
}

const PAGES: { [N in PageName]: Component<PageProps[N]> } = {
  login: LoginPage,
  issuerLogin: IssuerLoginPage,
  desktopLogin: DesktopLoginPage,
  consent: ConsentPage,
  spaces: SpacesPage,
  createSpace: CreateSpacePage,
  space: SpacePage,
  notFound: NotFoundPage,
  share: SharePage,
  docsIndex: DocsIndexPage,
  docsMarkdown: DocsMarkdownPage,
};

export interface RenderedPage {
  html: string;
  hydrationScript: string;
}

export async function renderPage<N extends PageName>(
  name: N,
  props: PageProps[N],
): Promise<RenderedPage> {
  const Page = PAGES[name] as Component<PageProps[N]>;
  if (!PAGE_META[name].hydrate) {
    const html = await renderToStringAsync(
      () => (
        <NoHydration>
          <Page {...props} />
        </NoHydration>
      ),
      { noScripts: true } as never,
    );
    return { html, hydrationScript: "" };
  }

  const html = await renderToStringAsync(() => (
    <Suspense>
      <Page {...props} />
    </Suspense>
  ));
  return { html, hydrationScript: generateHydrationScript() };
}
