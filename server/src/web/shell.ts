import { generatePaletteCss } from "#utils/color.ts";
import { escapeHtml } from "#utils/html.ts";
import { THEME_COLORS } from "#utils/themePreference.ts";
import { PAGE_DATA_ID, PAGE_ROOT_ID, type PageName } from "./pages.ts";

interface DocumentOptions {
  variant: "app" | "landing";
  lang: string;
  title: string;
  body: string;
  page: PageName;
  assetTags: string;
  hydrationScript: string;
  pageProps?: unknown;
  publicEnv: App.PublicEnv;
  brandColor?: string;
  spaceId?: string;
  dev: boolean;
}

function jsonForScript(value: unknown): string {
  return JSON.stringify(value)
    .replaceAll("<", "\\u003c")
    .replaceAll(" ", "\\u2028")
    .replaceAll(" ", "\\u2029");
}

function brandStyles(brandColor: string): string {
  const palette = generatePaletteCss(brandColor);
  return `
    :root { --color-primary: ${brandColor}; ${palette.light} }
    @media (prefers-color-scheme: dark) {
      :root:not([data-theme]) body { --color-primary: ${brandColor}; ${palette.dark} }
    }
    :root[data-theme="dark"] body { --color-primary: ${brandColor}; ${palette.dark} }
    :root[data-theme="light"] body { --color-primary: ${brandColor}; ${palette.light} }
  `;
}

function head(options: DocumentOptions): string {
  const { variant, dev } = options;
  const favicon = (suffix: "light" | "dark") => `/favicon_${dev ? "dev" : suffix}.png`;
  const tags = [
    `<meta charset="utf-8">`,
    `<link rel="icon" type="image/png" href="${favicon("light")}" media="(prefers-color-scheme: dark)">`,
    `<link rel="icon" type="image/png" href="${favicon("dark")}" media="(prefers-color-scheme: light)">`,
    variant === "app"
      ? `<meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover, interactive-widget=resizes-content">`
      : `<meta name="viewport" content="width=device-width, initial-scale=1.0">`,
    `<title>${escapeHtml(options.title)}</title>`,
    `<script type="application/json" id="env">${jsonForScript(options.publicEnv)}</script>`,
  ];

  if (variant === "app") {
    tags.push(
      `<link rel="manifest" href="${dev ? "/manifest.dev.json" : "/manifest.json"}">`,
      `<meta name="theme-color" content="${THEME_COLORS.light}" media="(prefers-color-scheme: light)">`,
      `<meta name="theme-color" content="${THEME_COLORS.dark}" media="(prefers-color-scheme: dark)">`,
    );
    if (options.brandColor) {
      tags.push(`<style>${brandStyles(options.brandColor)}</style>`);
    }
  }

  tags.push(options.hydrationScript, options.assetTags);
  return tags.join("\n    ");
}

export function renderDocument(options: DocumentOptions): string {
  const app = options.variant === "app";
  const spaceAttribute = app
    ? ` data-space-id="${escapeHtml(options.spaceId ?? "")}"`
    : "";
  const dataScript = `<script type="application/json" id="${PAGE_DATA_ID}">${jsonForScript({ page: options.page, props: options.pageProps })}</script>`;

  return `<!doctype html>
<html lang="${escapeHtml(options.lang)}">
  <head>
    ${head(options)}
  </head>
  <body class="bg-background font-sans"${spaceAttribute}>
    ${app ? `<title-bar aria-hidden="true"></title-bar>` : ""}
    <div id="${PAGE_ROOT_ID}" style="display: contents">${options.body}</div>
    ${dataScript}
  </body>
</html>
`;
}
