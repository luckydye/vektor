import "#components/title-bar.ts";
import "#styles/index.css";
import { hydratePage } from "./hydrate.tsx";
import { PAGE_DATA_ID, type PageName } from "./pages.ts";

const PAGE_CLIENTS: Record<PageName, (props: unknown) => Promise<unknown> | undefined> = {
  login: (props) =>
    import("./pages/LoginPage.tsx").then((m) => hydratePage(m.LoginPage, props)),
  issuerLogin: (props) =>
    import("./pages/IssuerLoginPage.tsx").then((m) =>
      hydratePage(m.IssuerLoginPage, props),
    ),
  desktopLogin: (props) =>
    import("./pages/DesktopLoginPage.tsx").then((m) =>
      hydratePage(m.DesktopLoginPage, props),
    ),
  consent: (props) =>
    import("./pages/ConsentPage.tsx").then((m) => hydratePage(m.ConsentPage, props)),
  spaces: (props) =>
    import("./pages/SpacesPage.tsx").then((m) => hydratePage(m.SpacesPage, props)),
  createSpace: (props) =>
    import("./pages/CreateSpacePage.tsx").then((m) =>
      hydratePage(m.CreateSpacePage, props),
    ),
  space: (props) =>
    import("./pages/SpacePage.tsx").then((m) => hydratePage(m.SpacePage, props)),
  notFound: () => undefined,
  share: () => import("./share/client.ts"),
  docsIndex: () => import("./docs/client.ts"),
  docsMarkdown: () => import("./docs/client.ts"),
};

const data: { page: PageName; props?: unknown } = JSON.parse(
  document.getElementById(PAGE_DATA_ID)?.textContent ?? "{}",
);

/** Plays the arrival in a new space, which waits for the page as starting it would make it stutter. */
async function arrive(root: HTMLElement) {
  await new Promise((painted) => requestAnimationFrame(() => setTimeout(painted)));
  root.dataset.entering = "playing";
  const arriving = () =>
    document
      .getAnimations()
      .filter(
        (one) =>
          one instanceof CSSAnimation &&
          one.animationName === "enter-space-rise" &&
          one.playState !== "finished",
      );
  // A view that gives way to another one takes its animations along, and new ones begin.
  for (let rising = arriving(); rising.length > 0; rising = arriving()) {
    await Promise.allSettled(rising.map((one) => one.finished));
  }
  delete root.dataset.entering;
}

try {
  if (data.page) await PAGE_CLIENTS[data.page](data.props);
} finally {
  if (document.documentElement.dataset.entering) void arrive(document.documentElement);
}
