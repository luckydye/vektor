import { kebabToTitle } from "#utils/utils.ts";

/** The files `vektor extension init` scaffolds: a sandboxed app in its own folder. */
export function appScaffoldFiles(id: string): Record<string, string> {
  const name = kebabToTitle(id);
  return {
    "manifest.json": `${JSON.stringify(
      {
        id,
        name,
        version: "1.0.0",
        description: "",
        entries: { app: "app/main.js" },
        permissions: ["documents:read"],
        routes: [
          {
            path: id,
            title: name,
            menuItem: { title: name },
            placements: ["standalone", "home"],
          },
        ],
      },
      null,
      2,
    )}\n`,
    "app/main.js": `import { html, view } from "vektor";

view("${id}", () => html\`<v-page heading="${name}"></v-page>\`);
`,
  };
}
