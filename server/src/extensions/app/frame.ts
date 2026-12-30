import litHtmlSource from "lit-html?raw";
import interUrl from "@fontsource-variable/inter/files/inter-latin-wght-normal.woff2?url";
import { api } from "#api/client.ts";
import { MOBILE_QUERY } from "#composeables/useIsMobile.ts";
import { callAppBridge, PreviewRefusal } from "#extensions/app/bridge.ts";
import type { AppBundle } from "#extensions/app/bundle.ts";
import { appAllows } from "#extensions/app/permissions.ts";
import { realtimeTopics } from "#realtime/protocol.ts";
import kitSource from "./kit.js?raw";
import runtimeSource from "./runtime.js?raw";

interface AppFrameOptions {
  spaceId: string;
  bundle: AppBundle;
  /** The path being shown: a route of the app, or something below one. */
  routePath: string;
  documentId: string | null;
  data?: unknown;
  /** The title already shown around the app, which its own heading then does not repeat. */
  title?: string;
  /** Fill the container and scroll inside it, rather than growing with the content. */
  fill: boolean;
  /** Previews a draft: its calls may not change anything. */
  readOnly: boolean;
}

/** Tailwind's spacing steps, for the styles an app brings itself. */
const SPACING_STEPS = [1, 2, 3, 4, 5, 6, 8, 10, 12, 16];

/** The page around the UI kit, whose elements bring their own styles. */
const PAGE_STYLES = `
  :root {
    ${SPACING_STEPS.map((step) => `--spacing-${step}: ${step / 4}rem;`).join(" ")}
  }
  :root.fill { --page-padding: 1rem; --page-height: 100dvh; }
  /* Not on the root, where the size would scale every rem of the kit. */
  body {
    margin: 0;
    font: 400 0.8125rem / 1.1875rem "Inter Variable", system-ui, sans-serif;
    color: var(--color-ink);
    accent-color: var(--color-accent);
    -webkit-font-smoothing: antialiased;
  }
  body > #app-error { margin: var(--page-padding, 0); }
  form > #app-error { margin-top: var(--spacing-4); }
  a { color: var(--color-accent-text); text-underline-offset: 0.2em; }
`;

/** The design tokens the UI kit is built on, copied into the frame whenever the theme changes. */
const KIT_TOKENS = [
  "--color-surface",
  "--color-surface-elevated",
  "--color-surface-sunken",
  "--color-surface-hover",
  "--color-surface-selected",
  "--color-surface-active",
  "--color-ink",
  "--color-ink-muted",
  "--color-ink-subtle",
  "--color-ink-disabled",
  "--color-ink-on-accent",
  "--color-line",
  "--color-line-strong",
  "--color-accent",
  "--color-accent-hover",
  "--color-accent-text",
  "--color-accent-soft",
  "--color-accent-line",
  "--color-danger",
  "--color-danger-text",
  "--color-danger-soft",
  "--color-danger-line",
  "--color-success",
  "--color-success-text",
  "--color-success-soft",
  "--color-success-line",
  "--color-warning",
  "--color-warning-text",
  "--color-warning-soft",
  "--color-warning-line",
  "--color-info",
  "--color-info-text",
  "--color-info-soft",
  "--color-info-line",
  "--radius-control",
  "--radius-card",
  "--radius-panel",
  "--shadow-e1",
  "--shadow-e3",
  "--shadow-e4",
] as const;

/** Vektor's type scale, under the names Tailwind has for the steps. */
const TEXT_TOKENS = {
  "--text-xs": "--text-ui-xs",
  "--text-sm": "--text-ui-sm",
  "--text-base": "--text-ui",
  "--text-lg": "--text-ui-lg",
  "--text-xl": "--text-title-xs",
  "--text-2xl": "--text-title",
} as const;

/**
 * The frame has an opaque origin, so it holds no session, and this policy blocks its requests.
 * WebRTC is the gap: browsers have no policy for it, so an app is confined but still has to be reviewed.
 */
const FRAME_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline' blob:",
  "style-src 'unsafe-inline'",
  "img-src data: blob:",
  "media-src data: blob:",
  "font-src data:",
  "form-action 'none'",
  "base-uri 'none'",
].join("; ");

/** Turns the modules into blobs behind an import map, then hands over to the runtime. */
const BOOT_SCRIPT = `
addEventListener("message", (event) => {
  const { modules, init } = event.data;
  const imports = Object.fromEntries(
    Object.entries(modules).map(([path, source]) => [
      path,
      URL.createObjectURL(new Blob([source], { type: "text/javascript" })),
    ]),
  );
  const map = document.createElement("script");
  map.type = "importmap";
  map.textContent = JSON.stringify({ imports });
  document.head.append(map);
  import("vektor").then((runtime) => runtime.start(event.ports[0], init));
}, { once: true });
parent.postMessage("vektor:app-ready", "*");
`;

/** What the frame shows before the app does: the bars that stood in its place until then. */
function loadingStyles(): string {
  const { colorScheme } = getComputedStyle(document.documentElement);
  const color = getComputedStyle(document.body).getPropertyValue("--color-skeleton");
  if (!color) throw new Error("Design token --color-skeleton is missing");
  return `
    :root { color-scheme: ${colorScheme}; }
    body { margin: 0; }
    #app-loading { display: flex; flex-direction: column; gap: 0.75rem; padding: 1.5rem; }
    #app-loading i { width: 80%; height: 0.75rem; border-radius: 0.25rem; background: ${color}; animation: pulse 2s cubic-bezier(0.4, 0, 0.6, 1) infinite; }
    #app-loading i:first-child { width: 33.3%; height: 1rem; }
    #app-loading i:last-child { width: 66.6%; }
    @keyframes pulse { 50% { opacity: 0.5; } }
  `;
}

function frameDocument(): string {
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${FRAME_CSP}"><style>${loadingStyles()}</style></head><body><div id="app-loading" role="status" aria-label="Loading"><i></i><i></i><i></i></div><main id="app"></main><script>${BOOT_SCRIPT}</script></body></html>`;
}

function readTheme(): Record<string, string> {
  const computed = getComputedStyle(document.body);
  const theme: Record<string, string> = {
    "color-scheme": getComputedStyle(document.documentElement).colorScheme,
  };
  const tokens = [
    ...KIT_TOKENS.map((token) => [token, token] as const),
    ...Object.entries(TEXT_TOKENS),
  ];
  for (const [name, token] of tokens) {
    const value = computed.getPropertyValue(token);
    if (!value) throw new Error(`Design token ${token} is missing`);
    theme[name] = value;
  }
  return theme;
}

/** Calls back when the page switches between light and dark, or phone and desktop. */
function watchTheme(onChange: () => void): () => void {
  const observer = new MutationObserver(onChange);
  observer.observe(document.documentElement, { attributeFilter: ["data-theme"] });
  const queries = ["(prefers-color-scheme: dark)", MOBILE_QUERY].map((query) =>
    matchMedia(query),
  );
  for (const query of queries) query.addEventListener("change", onChange);
  return () => {
    observer.disconnect();
    for (const query of queries) query.removeEventListener("change", onChange);
  };
}

function findRoute(bundle: AppBundle, routePath: string): string {
  const route = bundle.routes
    .map((candidate) => candidate.path)
    .filter((path) => routePath === path || routePath.startsWith(`${path}/`))
    .sort((a, b) => b.length - a.length)[0];
  if (route === undefined) {
    throw new Error(`App '${bundle.id}' has no route for '${routePath}'`);
  }
  return route;
}

export interface MountedApp {
  unmount(): void;
  /** Tells the running app that another document is open, without starting it again. */
  showDocument(documentId: string | null): void;
}

/** Runs an app in a sandboxed frame inside `container`, until it is unmounted. */
export async function mountAppFrame(
  container: HTMLElement,
  options: AppFrameOptions,
): Promise<MountedApp> {
  const { spaceId, bundle, routePath, data, title, fill, readOnly } = options;
  let { documentId } = options;
  const route = findRoute(bundle, routePath);
  const app = {
    spaceId,
    extensionId: bundle.id,
    permissions: bundle.permissions,
    readOnly,
  };
  // On a phone the floating dock covers the end of a page; a titled panel already ends above it.
  const readFrameTheme = () => ({
    ...readTheme(),
    "--page-end":
      fill && title === undefined && matchMedia(MOBILE_QUERY).matches
        ? "6rem"
        : "var(--page-padding)",
  });
  const [user, font] = await Promise.all([
    api.users.me(),
    fetch(interUrl).then((response) => {
      if (!response.ok) throw new Error(`Loading the UI font failed: ${response.status}`);
      return response.arrayBuffer();
    }),
  ]);

  const { port1: port, port2: framePort } = new MessageChannel();
  const frame = document.createElement("iframe");
  frame.title = bundle.name;
  frame.setAttribute("sandbox", "allow-scripts allow-forms");
  frame.style.cssText = "display: block; width: 100%; height: 100%; border: 0";
  frame.srcdoc = frameDocument();

  port.onmessage = async ({ data: message }: MessageEvent) => {
    if (message.type === "height") {
      if (!fill) frame.style.height = `${Number(message.height)}px`;
      return;
    }
    const { id } = message;
    try {
      const result = await callAppBridge(app, message.method, message.args);
      port.postMessage({ type: "result", id, result });
    } catch (error) {
      port.postMessage({
        type: "result",
        id,
        error: error instanceof Error ? error.message : String(error),
        refusedInPreview: error instanceof PreviewRefusal,
      });
    }
  };

  function connect(event: MessageEvent) {
    const target = frame.contentWindow;
    if (!target || event.source !== target || event.data !== "vektor:app-ready") return;
    window.removeEventListener("message", connect);
    const init = {
      entry: bundle.entry,
      styles: [PAGE_STYLES, bundle.styles],
      font,
      theme: readFrameTheme(),
      title: title ?? "",
      context: {
        extensionId: bundle.id,
        spaceId,
        route,
        path: routePath.slice(route.length + 1),
        documentId,
        data,
        fill,
        preview: readOnly,
        user: { id: user.id, name: user.name },
      },
    };
    const modules = {
      ...bundle.modules,
      "lit-html": litHtmlSource,
      vektor: runtimeSource,
      "vektor/kit": kitSource,
    };
    // An opaque origin has no name to address; the port goes to this frame's window only.
    target.postMessage({ modules, init }, "*", [framePort]);
  }
  window.addEventListener("message", connect);

  const stopWatchingTheme = watchTheme(() =>
    port.postMessage({ type: "theme", theme: readFrameTheme() }),
  );
  const unsubscribe = appAllows(bundle.permissions, "documents:read")
    ? api.subscribeToTopics(
        spaceId,
        [
          realtimeTopics.documentTree,
          realtimeTopics.documents,
          realtimeTopics.properties,
        ],
        () => port.postMessage({ type: "change" }),
      )
    : null;

  container.append(frame);

  return {
    unmount() {
      window.removeEventListener("message", connect);
      stopWatchingTheme();
      unsubscribe?.();
      port.close();
      frame.remove();
    },
    showDocument(next) {
      documentId = next;
      port.postMessage({ type: "document", documentId });
    },
  };
}
