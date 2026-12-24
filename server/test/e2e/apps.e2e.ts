import { expect, test } from "@playwright/test";
import { createZipBuffer } from "#utils/zip.ts";

const SPACE = process.env.VEKTOR_E2E_SPACE ?? "visual";

const SOURCE = `
import { context, documents, html, openDocument, state, view } from "vektor";
import { title } from "app/title.js";

const app = state({ message: "" });
const attempt = async (action) => {
  try {
    await action();
    app.message = "worked";
  } catch (error) {
    app.message = "refused: " + error.message;
  }
};

view("team-board", () => html\`
  <v-page heading=\${title}>
  <v-button @click=\${() => attempt(async () => {
    const { id } = await documents.create({ properties: { title: "Made by the app" } });
    await documents.archive(id);
  })}>Create</v-button>
  <v-button @click=\${() => attempt(() => fetch("/api/v1/spaces"))}>Fetch</v-button>
  <v-button @click=\${() => attempt(() => parent.document.title)}>Escape</v-button>
  <v-button @click=\${async () => openDocument((await documents.list()).documents[0].id)}>Open</v-button>
  <v-button @click=\${() => documents.create({ properties: { title: "Uncaught" } })}>Save</v-button>
  <form @submit=\${() => documents.create({ properties: { title: "Sent" } })}>
    <v-input label="Company" name="title" required></v-input>
    <v-button type="submit">Send</v-button>
  </form>
  <v-select label="Stage" .options=\${["Lead", "Won"]} @change=\${(event) => {
    app.message = "stage " + event.target.value;
  }}></v-select>
  <p role="status">\${app.message}</p>
  <p data-testid="document">\${context.documentId ?? "none"}</p>
  </v-page>
\`);
`;

test("an app is previewed read-only, applied, and becomes the home", async ({
  page,
  request,
}) => {
  const spaces = (await (await request.get("/api/v1/spaces")).json()) as Array<{
    id: string;
  }>;
  const spaceId = spaces[0]?.id;
  if (!spaceId) throw new Error("seed produced no space");

  const saved = await request.post(`/api/v1/spaces/${spaceId}/extension-drafts`, {
    multipart: {
      file: {
        name: "team-board.zip",
        mimeType: "application/zip",
        buffer: createZipBuffer(
          Object.entries({
            "manifest.json": JSON.stringify({
              id: "team-board",
              name: "Team board",
              version: "1.0.0",
              entries: { app: "app/main.js" },
              permissions: ["documents:read", "documents:write"],
              routes: [
                {
                  path: "team-board",
                  title: "Team board",
                  menuItem: { title: "Team board" },
                  placements: ["standalone", "home"],
                },
              ],
            }),
            "app/main.js": SOURCE,
            "app/title.js": 'export const title = "Our board";',
          }).map(([name, content]) => ({ name, data: Buffer.from(content) })),
        ),
      },
    },
  });
  expect(saved.status()).toBe(201);

  const app = page.frameLocator('iframe[title="Team board"]');
  const status = app.getByRole("status");

  const setPreferences = async (preferences: Record<string, string>) => {
    const response = await request.patch(`/api/v1/spaces/${spaceId}`, {
      data: { preferences },
    });
    expect(response.ok()).toBe(true);
  };
  const appLink = page.locator(`a[href="/${SPACE}/x/team-board"]`);

  try {
    await page.goto(`/${SPACE}`);
    await page.getByRole("button", { name: /Team board/ }).click();
    await expect(app.getByRole("heading", { name: "Our board" })).toBeVisible();
    await app.getByRole("button", { name: "Create" }).click();
    await expect(status).toContainText("refused: This is a preview");

    await app.getByRole("button", { name: "Save" }).click();
    await expect(page.locator("#toast-container")).toContainText("This is a preview");

    const company = app.getByRole("textbox", { name: "Company" });
    await app.getByRole("button", { name: "Send" }).click();
    await expect(company).toHaveAttribute("aria-invalid", "true");
    await expect(company).toBeFocused();
    await expect(app.getByRole("alert")).toHaveCount(0);
    await company.fill("Acme");
    await expect(company).toHaveAttribute("aria-invalid", "false");
    await company.press("Enter");
    await expect(app.locator("form").getByRole("alert")).toContainText(
      "This is a preview",
    );
    await company.fill("Acme Ltd");
    await expect(app.getByRole("alert")).toHaveCount(0);

    const stage = app.getByRole("combobox", { name: "Stage" });
    await stage.click();
    await app.getByRole("option", { name: "Won" }).click();
    await expect(status).toHaveText("stage Won");
    await stage.press("ArrowUp");
    await stage.press("ArrowUp");
    await stage.press("Enter");
    await expect(status).toHaveText("stage Lead");

    await app.getByRole("button", { name: "Create" }).click();
    await expect(status).toContainText("refused: This is a preview");
    await expect(app.getByTestId("document")).toHaveText("none");
    await app.getByRole("button", { name: "Open" }).click();
    await expect(app.getByTestId("document")).not.toHaveText("none");
    await expect(status, "opening a document must not restart the app").toContainText(
      "refused",
    );

    await page.getByRole("button", { name: "Add to space" }).click();
    await expect(page.getByText("Create, change and archive documents")).toBeVisible();
    await page.locator('button[form="dialog-host-form"]').click();
    await appLink.click();
    await expect(page.locator(".docked-panel")).toHaveCount(0);
    await expect(app.getByRole("heading", { name: "Our board" })).toBeVisible();
    await app.getByRole("button", { name: "Create" }).click();
    await expect(status).toHaveText("worked");
    for (const name of ["Fetch", "Escape"]) {
      await app.getByRole("button", { name }).click();
      await expect(status, `${name} must not leave the sandbox`).toContainText("refused");
    }

    await setPreferences({
      homeApp: "team-board:team-board",
      sidebar: JSON.stringify({
        sections: ["categories", "apps"],
        hiddenSections: [],
        apps: [],
        hiddenApps: ["team-board:team-board"],
      }),
    });
    await page.goto(`/${SPACE}`);
    await expect(app.getByRole("heading", { name: "Our board" })).toBeVisible();
    await expect(appLink).toHaveCount(0);
  } finally {
    await setPreferences({ homeApp: "", sidebar: "" });
    await request.delete(`/api/v1/spaces/${spaceId}/extensions/team-board`);
  }
});

test("a bot's app opens beside its chat and follows every change", async ({
  page,
  request,
}) => {
  const spaces = (await (await request.get("/api/v1/spaces")).json()) as Array<{
    id: string;
  }>;
  const spaceId = spaces[0]?.id;
  const opened = await request.post("/api/v1/chat/acp", {
    headers: { "X-Space-Id": spaceId },
    data: {
      jsonrpc: "2.0",
      id: 1,
      method: "session/new",
      params: { visibility: "space", title: "Builder" },
    },
  });
  const { result } = await opened.json();
  await page.goto(`/${SPACE}/bots/${result.sessionId}`);

  const ask = async (command: string) => {
    await page.locator(".chat-composer-slot [contenteditable=true]").click();
    await page.keyboard.type(`Run: ${command}`);
    await page.keyboard.press("Enter");
  };
  const app = page.frameLocator('iframe[title="Tracker"]');

  await ask("vektor extension init tracker && vektor extension draft tracker");
  await expect(app.getByRole("heading", { name: "Tracker" })).toBeVisible();
  await expect(page.getByText("The command worked.")).toHaveCount(1);

  await ask(
    "sed -i s/Tracker/Errands/ tracker/app/main.js && vektor extension draft tracker",
  );
  await expect(app.getByRole("heading", { name: "Errands" })).toBeVisible();

  await page.getByRole("button", { name: "Discard" }).click();
  await page.locator('button[form="dialog-host-form"]').click();
  await expect(page.locator(".docked-panel")).toHaveCount(0);
});
