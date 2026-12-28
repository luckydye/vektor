import { For, type JSX } from "solid-js";
import { DOCS_NAVIGATION } from "#web/docs/navigation.ts";
import { DocsNav, type OutlineEntry } from "./DocsNav.tsx";

interface DocsLayoutProps {
  currentPath: string;
  outline?: OutlineEntry[];
  children: JSX.Element;
}

export function DocsLayout(props: DocsLayoutProps) {
  return (
    <div class="flex min-h-screen flex-col">
      <header class="sticky top-0 z-10 border-primary-600/12 border-b bg-background/80 backdrop-blur-sm">
        <div class="mx-auto flex h-16 max-w-[84rem] items-center gap-3 px-5 sm:px-6">
          <a href="/" class="docs-logo shrink-0">
            <img
              src="/favicon_dark.png"
              alt=""
              class="docs-logo-mark docs-logo-mark-light"
            />
            <img
              src="/favicon_light.png"
              alt=""
              class="docs-logo-mark docs-logo-mark-dark"
            />
            Vektor
          </a>
          <span class="text-neutral-300">/</span>
          <a
            href="/docs"
            class="font-medium text-neutral-500 text-size-medium transition-colors hover:text-primary-700"
          >
            Docs
          </a>
        </div>
      </header>

      <main class="mx-auto w-full max-w-[84rem] flex-1 px-5 sm:px-6">
        <div class="lg:grid lg:grid-cols-[15rem_minmax(0,1fr)] lg:gap-12">
          {}
          <aside class="hidden border-primary-600/12 border-r lg:block">
            <nav
              class="docs-nav sticky top-16 max-h-[calc(100vh-4rem)] overflow-y-auto py-10 pr-6"
              aria-label="Documentation"
            >
              <For each={DOCS_NAVIGATION}>
                {(group) => (
                  <div class="mb-8">
                    <DocsNav
                      title={group.title}
                      links={group.links}
                      currentPath={props.currentPath}
                      outline={props.outline}
                    />
                  </div>
                )}
              </For>
            </nav>
          </aside>

          {}
          <article class="min-w-0 py-10 lg:py-14">
            {}
            <details class="mb-8 lg:hidden">
              <summary class="flex cursor-pointer items-center justify-between rounded-xl border border-primary-600/20 bg-primary-600/5 px-4 py-3 font-semibold text-primary-700 text-size-medium">
                Browse documentation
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
                >
                  <path d="M6 9l6 6 6-6" />
                </svg>
              </summary>
              <div class="mt-3 rounded-xl border border-primary-600/15 p-4">
                <For each={DOCS_NAVIGATION}>
                  {(group) => (
                    <div class="mb-4 last:mb-0">
                      <DocsNav
                        title={group.title}
                        links={group.links}
                        currentPath={props.currentPath}
                        outline={props.outline}
                      />
                    </div>
                  )}
                </For>
              </div>
            </details>

            <div class="max-w-[64rem]">{props.children}</div>
          </article>
        </div>
      </main>
    </div>
  );
}
