export const PAGE_META = {
  login: {
    variant: "landing",
    hydrate: true,
    module: "src/web/pages/LoginPage.tsx",
  },
  issuerLogin: {
    variant: "landing",
    hydrate: true,
    module: "src/web/pages/IssuerLoginPage.tsx",
  },
  desktopLogin: {
    variant: "landing",
    hydrate: true,
    module: "src/web/pages/DesktopLoginPage.tsx",
  },
  spaces: { variant: "app", hydrate: true, module: "src/web/pages/SpacesPage.tsx" },
  createSpace: {
    variant: "app",
    hydrate: true,
    module: "src/web/pages/CreateSpacePage.tsx",
  },
  consent: {
    variant: "landing",
    hydrate: true,
    module: "src/web/pages/ConsentPage.tsx",
  },
  space: { variant: "app", hydrate: true, module: "src/web/pages/SpacePage.tsx" },
  notFound: { variant: "app", hydrate: false, module: undefined },
  share: { variant: "app", hydrate: false, module: "src/web/share/client.ts" },
  docsIndex: { variant: "landing", hydrate: false, module: "src/web/docs/client.ts" },
  docsMarkdown: {
    variant: "landing",
    hydrate: false,
    module: "src/web/docs/client.ts",
  },
} as const satisfies Record<
  string,
  { variant: "app" | "landing"; hydrate: boolean; module: string | undefined }
>;

export type PageName = keyof typeof PAGE_META;

export const CLIENT_ENTRY = "src/web/client.tsx";

export const GLOBAL_STYLES = "src/styles/index.css";

export const PAGE_DATA_ID = "page-data";
export const PAGE_ROOT_ID = "app";
