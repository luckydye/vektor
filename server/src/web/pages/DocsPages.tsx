import { For } from "solid-js";
import docStyles from "#editor/css/document.css?inline";
import docsProseStyles from "#styles/docs.css?inline";
import { raw } from "#web/raw.ts";
import { DocsLayout } from "./DocsLayout.tsx";

export interface DocsIndexPageProps {
  currentPath: string;
}

const INDEX_PAGES = [
  {
    href: "/docs/api",
    title: "API",
    description: "REST endpoints for spaces, documents, workflows, and extensions.",
  },
  {
    href: "/docs/permissions",
    title: "Permissions",
    description: "Roles, features, scopes, groups, and who may grant what.",
  },
  {
    href: "/docs/extensions",
    title: "Extensions",
    description: "Build and package extensions that add jobs, tools, and UI to Vektor.",
  },
];

export function DocsIndexPage(props: DocsIndexPageProps) {
  return (
    <DocsLayout currentPath={props.currentPath}>
      <h1
        class="mb-2 font-semibold text-2xl text-neutral-900"
        style="letter-spacing: -0.02em"
      >
        Documentation
      </h1>
      <p class="mb-8 text-neutral-500">
        Guides and references for building on and integrating with Vektor.
      </p>

      <div class="grid gap-4 sm:grid-cols-2">
        <For each={INDEX_PAGES}>
          {(page) => (
            <a
              href={page.href}
              class="group block rounded-xl border border-neutral-200 bg-background p-5 transition-all hover:border-primary-300 hover:shadow-sm"
            >
              <h2 class="mb-1 flex items-center gap-1.5 font-semibold text-neutral-900">
                {page.title}
                <svg
                  aria-hidden="true"
                  width="14"
                  height="14"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  class="text-neutral-400 transition-all group-hover:translate-x-0.5 group-hover:text-primary-500"
                >
                  <path d="M5 12h14M12 5l7 7-7 7" />
                </svg>
              </h2>
              <p class="text-neutral-500 text-size-medium">{page.description}</p>
            </a>
          )}
        </For>
      </div>
    </DocsLayout>
  );
}

export interface DocsMarkdownPageProps {
  currentPath: string;
  html: string;
  outline: { slug: string; text: string }[];
}

export function DocsMarkdownPage(props: DocsMarkdownPageProps) {
  return (
    <DocsLayout currentPath={props.currentPath} outline={props.outline}>
      {raw(
        `<docs-content><template shadowrootmode="open"><style>${docStyles}</style><style>${docsProseStyles}</style>${props.html}</template></docs-content>`,
      )}
    </DocsLayout>
  );
}
