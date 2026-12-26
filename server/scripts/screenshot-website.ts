import { existsSync } from "node:fs";
import { type Browser, chromium, type Page } from "@playwright/test";
import * as Y from "yjs";
import { transform } from "#files/native/addon.ts";
import { WsMsgType, wsDecode, wsDecodeYjsUpdate, wsEncode } from "#realtime/protocol.ts";
import { startTestServer, testBaseUrl, waitForServer } from "#test/helpers/server.ts";
import { ORGANIZATION_TOUR_KEY } from "#utils/onboarding.ts";
import { THEME_STORAGE_KEY } from "#utils/themePreference.ts";

const PORT = Number(process.env.VEKTOR_SHOT_PORT ?? 4397);
const APP_DIR = new URL("..", import.meta.url).pathname;

const OUT_DIR =
  process.env.VEKTOR_WEBSITE_IMAGES ?? `${APP_DIR}../../vektor-cloud/src/assets/images`;

const KANBAN_DIR =
  process.env.VEKTOR_KANBAN_DIR ?? `${APP_DIR}../../vektor-cloud/data/extensions/kanban`;

const VIEWPORT = { width: 1440, height: 1000 };
const SCALE = Number(process.env.VEKTOR_SHOT_SCALE ?? 1);

const QUALITY = Number(process.env.VEKTOR_SHOT_QUALITY ?? 92);

type Theme = "light" | "dark";
const THEMES: Theme[] = ["light", "dark"];

interface Shot {
  name: string;
  path: (seeded: Seeded) => string;
  ready: string;
  settleMs?: number;
  prepare?: (page: Page) => Promise<void>;
  after?: (page: Page) => Promise<void>;
}

const SHOTS: Shot[] = [
  {
    name: "vektor-editor",
    path: (seeded) => `/${seeded.space}/doc/${seeded.narrative}`,
    ready: "h2:has-text('Launch checklist')",
  },
  {
    name: "vektor-canvas",
    path: (seeded) => `/${seeded.space}/doc/${seeded.canvas}`,
    ready: "vektor-canvas",
    settleMs: 1600,
    prepare: async (page) => {
      await page.keyboard.press("f");
      await page.evaluate(() => (document.activeElement as HTMLElement)?.blur());
      await page.mouse.move(VIEWPORT.width / 2, 120);
    },
  },
  {
    name: "vektor-database",
    path: (seeded) => `/${seeded.space}/doc/${seeded.roadmap}`,
    ready: "text=Onboarding templates",
    settleMs: 900,
    prepare: async (page) => {
      await page.getByRole("button", { name: "Collapse sidebar" }).click();
      await page.waitForTimeout(400);
    },
    after: async (page) => {
      await page.getByRole("button", { name: "Expand sidebar" }).click();
      await page.waitForTimeout(400);
    },
  },
  {
    name: "vektor-workspace",
    path: (seeded) => `/${seeded.space}/`,
    ready: "text=Space Activity",
    settleMs: 900,
  },
];

const SPACE = { name: "Northstar Studio", slug: "northstar-studio" };

const CATEGORIES = [
  { name: "Strategy", slug: "strategy", color: "#7c3aed" },
  { name: "Product", slug: "product", color: "#2563eb" },
  { name: "Design", slug: "design", color: "#ec4899" },
  { name: "Research", slug: "research", color: "#14b8a6" },
  { name: "Operations", slug: "operations", color: "#f59e0b" },
];

const NARRATIVE_HTML = `
<h1>Spring launch narrative</h1>
<p>The spring release gives creative teams a calmer place to turn scattered thinking into durable, connected knowledge.</p>
<h2>The promise</h2>
<blockquote><p><em>One collaborative workspace for the notes, decisions, data, and visual thinking that move a team forward.</em></p></blockquote>
<h2>Audience</h2>
<ul>
<li><strong>Creative leads</strong> aligning a cross-functional launch.</li>
<li><strong>Product teams</strong> connecting discovery to delivery.</li>
<li><strong>Studios</strong> that want an open, adaptable home for client knowledge.</li>
</ul>
<h2>Story arc</h2>
<ol>
<li>Show the cost of fragmented creative work.</li>
<li>Reveal a workspace where every format stays connected.</li>
<li>Prove ownership through self-hosting, APIs, and extensions.</li>
</ol>
<h2>Launch checklist</h2>
<ul>
<li>Align the story across product, design, and community.</li>
<li>Invite early teams into the hosted beta.</li>
<li>Publish extension guides for makers.</li>
</ul>
`.trim();

const PAGES: { title: string; category: string; parent?: string; body: string }[] = [
  { title: "Brand voice", category: "strategy", body: "How Northstar sounds in public." },
  { title: "Northstar 2026", category: "strategy", body: "The three-year view." },
  {
    title: "2026 success measures",
    category: "strategy",
    parent: "Northstar 2026",
    body: "What we will hold ourselves to.",
  },
  {
    title: "Positioning principles",
    category: "strategy",
    parent: "Northstar 2026",
    body: "Where we stand against the alternatives.",
  },
  {
    title: "Beta launch retrospective",
    category: "product",
    body: "What the private beta taught us.",
  },
  {
    title: "Launch decisions",
    category: "product",
    parent: "Spring launch narrative",
    body: "Decisions and the reasoning behind them.",
  },
  {
    title: "Messaging matrix",
    category: "product",
    parent: "Spring launch narrative",
    body: "One message per audience.",
  },
  { title: "Studio critique board", category: "design", body: "Weekly critique notes." },
  {
    title: "Vektor design language",
    category: "design",
    body: "The system behind the interface.",
  },
  {
    title: "Interaction principles",
    category: "design",
    parent: "Vektor design language",
    body: "How the interface should feel.",
  },
  {
    title: "Visual foundations",
    category: "design",
    parent: "Vektor design language",
    body: "Type, colour, and spacing.",
  },
  {
    title: "Interview 08 · Creative directors",
    category: "research",
    body: "Notes from the eighth interview.",
  },
  { title: "Signals digest", category: "research", body: "What we heard this month." },
  {
    title: "Decision record template",
    category: "operations",
    body: "Copy this for every significant decision.",
  },
];

const ROADMAP = {
  title: "Launch roadmap",
  category: "product",
  kanban: {
    statusProperty: "Status",
    columns: ["Exploring", "Planned", "In progress", "Review"].map((value) => ({
      value,
      title: value,
    })),
    cardFields: ["Owner", "Priority", "Target date"],
  },
  rows: [
    {
      title: "Public hosted beta",
      Owner: "Maya Chen",
      Status: "In progress",
      Priority: "P0",
      "Target date": "2026-04-18",
    },
    {
      title: "Canvas multiplayer polish",
      Owner: "Leo Martins",
      Status: "Review",
      Priority: "P0",
      "Target date": "2026-04-09",
    },
    {
      title: "Database saved views",
      Owner: "Iris Okafor",
      Status: "Planned",
      Priority: "P1",
      "Target date": "2026-04-24",
    },
    {
      title: "Extension developer guide",
      Owner: "Noah Williams",
      Status: "In progress",
      Priority: "P1",
      "Target date": "2026-04-15",
    },
    {
      title: "Launch performance pass",
      Owner: "Amara Singh",
      Status: "Review",
      Priority: "P1",
      "Target date": "2026-04-11",
    },
    {
      title: "Onboarding templates",
      Owner: "Sofia Rossi",
      Status: "Exploring",
      Priority: "P2",
      "Target date": "2026-05-02",
    },
    {
      title: "Pricing page refresh",
      Owner: "Maya Chen",
      Status: "Exploring",
      Priority: "P2",
      "Target date": "2026-05-08",
    },
    {
      title: "Offline sync for canvases",
      Owner: "Leo Martins",
      Status: "Exploring",
      Priority: "P1",
      "Target date": "2026-05-20",
    },
    {
      title: "Template gallery",
      Owner: "Sofia Rossi",
      Status: "Exploring",
      Priority: "P2",
      "Target date": "2026-05-14",
    },
    {
      title: "Calendar view",
      Owner: "Iris Okafor",
      Status: "Planned",
      Priority: "P1",
      "Target date": "2026-04-30",
    },
    {
      title: "Workspace import from Notion",
      Owner: "Noah Williams",
      Status: "Planned",
      Priority: "P1",
      "Target date": "2026-04-28",
    },
    {
      title: "Launch webinar",
      Owner: "Amara Singh",
      Status: "Planned",
      Priority: "P2",
      "Target date": "2026-05-06",
    },
    {
      title: "Comment notifications",
      Owner: "Iris Okafor",
      Status: "In progress",
      Priority: "P1",
      "Target date": "2026-04-16",
    },
    {
      title: "Changelog and release notes",
      Owner: "Sofia Rossi",
      Status: "Review",
      Priority: "P2",
      "Target date": "2026-04-10",
    },
  ],
};

const COLUMN = { width: 420, height: 350, gap: 60, top: -180 };
const NOTE = { width: 190, height: 110 };

const STORY: {
  title: string;
  color: string;
  notes: { color: string; heading: string; body: string }[];
}[] = [
  {
    title: "01 · The tension",
    color: "#f472b6",
    notes: [
      {
        color: "#fee2e2",
        heading: "Context breaks",
        body: "Notes, boards, and trackers drift apart after every handoff.",
      },
      {
        color: "#fef3c7",
        heading: "Ownership fades",
        body: "Teams cannot see where decisions came from or who can act.",
      },
      {
        color: "#fae8ff",
        heading: "Creative history disappears",
        body: "The path to the final idea is lost.",
      },
    ],
  },
  {
    title: "02 · The promise",
    color: "#60a5fa",
    notes: [
      {
        color: "#dbeafe",
        heading: "One workspace",
        body: "Documents, data, and canvases stay connected.",
      },
      {
        color: "#fae8ff",
        heading: "Built together",
        body: "Presence, comments, and history live beside the work.",
      },
      {
        color: "#dcfce7",
        heading: "Yours to extend",
        body: "Self-host, automate, and build on an open foundation.",
      },
    ],
  },
  {
    title: "03 · The proof",
    color: "#34d399",
    notes: [
      {
        color: "#dcfce7",
        heading: "Write",
        body: "Capture the narrative and decisions with rich documents.",
      },
      {
        color: "#dbeafe",
        heading: "Structure",
        body: "Turn the plan into rows, properties, and workflows.",
      },
      {
        color: "#fef3c7",
        heading: "Explore",
        body: "Map the uncertain parts visually before they become a plan.",
      },
    ],
  },
];

function noteMarkdown(heading: string, body: string): string {
  return `**${heading}**\n\n${body}`;
}

function buildCanvasContent(): string {
  const shapes: unknown[] = [];
  const span = STORY.length * COLUMN.width + (STORY.length - 1) * COLUMN.gap;
  const left = -span / 2;
  let clock = 1_000;
  const nextTimestamp = () => {
    clock += 1_000;
    return clock;
  };

  shapes.push({
    id: "shape-story-title",
    type: "text",
    frame: { x: left, y: COLUMN.top - 90, width: 700, height: 48, rotation: 0 },
    style: { color: "transparent" },
    data: { text: "From scattered work to shared momentum", fontScale: 1 },
    updatedAt: nextTimestamp(),
  });

  for (const [index, column] of STORY.entries()) {
    const x = left + index * (COLUMN.width + COLUMN.gap);

    shapes.push({
      id: `shape-section-${index}`,
      type: "section",
      frame: {
        x,
        y: COLUMN.top,
        width: COLUMN.width,
        height: COLUMN.height,
        rotation: 0,
      },
      style: { color: column.color },
      data: { text: column.title },
      updatedAt: nextTimestamp(),
    });

    for (const [slot, note] of column.notes.entries()) {
      shapes.push({
        id: `shape-note-${index}-${slot}`,
        type: "geo",
        frame: {
          x: x + 10 + (slot % 2) * (NOTE.width + 20),
          y: COLUMN.top + 60 + Math.floor(slot / 2) * (NOTE.height + 30),
          width: NOTE.width,
          height: NOTE.height,
          rotation: 0,
        },
        style: { color: note.color },
        data: {
          kind: "rect",
          radius: 8,
          strokeWidth: 0,
          fontSize: 15,
          align: "start",
          valign: "top",
          text: noteMarkdown(note.heading, note.body),
        },
        updatedAt: nextTimestamp(),
      });
    }
  }

  return JSON.stringify({ version: 1, shapes, strokes: [] });
}

const FEATURED: { title: string; category: string }[] = [
  { title: "Spring launch narrative", category: "product" },
  { title: "Launch story map", category: "design" },
  { title: "Launch roadmap", category: "product" },
  { title: "Positioning principles", category: "strategy" },
  { title: "Visual foundations", category: "design" },
];

async function featureOnHome(
  api: string,
  spaceId: string,
  byTitle: ReadonlyMap<string, string>,
): Promise<void> {
  for (const featured of [...FEATURED].reverse()) {
    const id = byTitle.get(featured.title);
    if (!id) throw new Error(`cannot feature "${featured.title}": never created`);

    await Bun.sleep(1_050);

    const response = await fetch(`${api}/spaces/${spaceId}/documents/${id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ properties: { category: featured.category } }),
    });
    if (!response.ok) {
      throw new Error(`PATCH ${featured.title} -> ${response.status}`);
    }
  }
}

const COLLABORATORS: {
  id: string;
  name: string;
  color: string;
  phrase: string;
  select: boolean;
}[] = [
  {
    id: "maya",
    name: "Maya Chen",
    color: "#e5484d",
    phrase: "a calmer place to turn scattered thinking",
    select: true,
  },
  {
    id: "leo",
    name: "Leo Martins",
    color: "#0091ff",
    phrase: "aligning a cross-functional",
    select: false,
  },
  {
    id: "iris",
    name: "Iris Okafor",
    color: "#30a46c",
    phrase: "Align the story across product, design, and community.",
    select: true,
  },
];

function findPhrase(fragment: Y.XmlFragment, phrase: string): number {
  let position = 0;
  const walk = (node: Y.XmlElement | Y.XmlText | Y.XmlFragment): number | null => {
    if (node instanceof Y.XmlText) {
      const text = node
        .toDelta()
        .map((op: { insert: unknown }) =>
          typeof op.insert === "string" ? op.insert : " ",
        )
        .join("");
      const index = text.indexOf(phrase);
      if (index !== -1) return position + index;
      position += node.length;
      return null;
    }
    const element = node instanceof Y.XmlElement;
    if (element) position += 1;
    for (const child of node.toArray()) {
      const found = walk(child as Y.XmlElement | Y.XmlText);
      if (found !== null) return found;
    }
    if (element) position += 1;
    return null;
  };
  const found = walk(fragment);
  if (found === null)
    throw new Error(`collaborator phrase not in the document: "${phrase}"`);
  return found;
}

async function joinCollaborators(spaceId: string, documentId: string): Promise<void> {
  const url = `${baseUrl.replace(/^http/, "ws")}/events/${spaceId}`;
  const open = () =>
    new Promise<WebSocket>((resolve, reject) => {
      const socket = new WebSocket(url);
      socket.binaryType = "arraybuffer";
      socket.onopen = () => resolve(socket);
      socket.onerror = () => reject(new Error(`cannot open ${url}`));
    });

  const reader = await open();
  const doc = new Y.Doc();
  await new Promise<void>((resolve) => {
    reader.onmessage = (event) => {
      const { type, payload } = wsDecode(new Uint8Array(event.data as ArrayBuffer));
      if (type !== WsMsgType.YjsUpdate) return;
      Y.applyUpdate(doc, wsDecodeYjsUpdate(payload).update);
      resolve();
    };
    reader.send(wsEncode(WsMsgType.YjsJoin, { documentId }));
  });
  reader.close();
  const fragment = doc.getXmlFragment("default");

  for (const collaborator of COLLABORATORS) {
    const start = findPhrase(fragment, collaborator.phrase);
    const end = start + collaborator.phrase.length;
    const socket = await open();
    socket.send(
      wsEncode(WsMsgType.PresenceJoin, {
        room: documentId,
        clientId: `screenshot-${collaborator.id}`,
        user: { id: collaborator.id, name: collaborator.name, color: collaborator.color },
        state: {
          kind: "editor",
          focused: true,
          selection: {
            absoluteAnchor: collaborator.select ? start : end,
            absoluteHead: end,
          },
        },
      }),
    );
    setInterval(() => socket.send(wsEncode(WsMsgType.Ping, {})), 25_000);
  }
}

export interface Seeded {
  space: string;
  narrative: string;
  canvas: string;
  roadmap: string;
  roadmapId: string;
  expanded: string[];
}

const KANBAN_VIEW_ID = "kanban:kanban";

async function latestKanbanPackage(): Promise<string> {
  const { published } = (await Bun.file(`${KANBAN_DIR}/extension.json`).json()) as {
    published: Record<string, string>;
  };
  const [latest] = Object.entries(published).sort(([, a], [, b]) => b.localeCompare(a));
  if (!latest) throw new Error(`no published kanban version in ${KANBAN_DIR}`);
  return `${KANBAN_DIR}/versions/${latest[0]}.zip`;
}

async function seed(baseUrl: string): Promise<Seeded> {
  const api = `${baseUrl}/api/v1`;
  const post = async (path: string, body: unknown) => {
    const response = await fetch(`${api}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      throw new Error(`POST ${path} -> ${response.status} ${await response.text()}`);
    }
    return response.json();
  };

  const { space } = await post("/spaces", SPACE);

  const kanban = new FormData();
  kanban.append("file", Bun.file(await latestKanbanPackage()), "kanban.zip");
  const installed = await fetch(`${api}/spaces/${space.id}/extensions`, {
    method: "POST",
    body: kanban,
  });
  if (!installed.ok) {
    throw new Error(`kanban install -> ${installed.status} ${await installed.text()}`);
  }

  const expanded: string[] = [];
  for (const definition of CATEGORIES) {
    const { category } = await post(`/spaces/${space.id}/categories`, definition);
    expanded.push(category.id);
  }

  const createDocument = async (body: Record<string, unknown>) => {
    const { document } = await post(`/spaces/${space.id}/documents`, body);
    return document as { id: string; slug: string };
  };

  const narrative = await createDocument({
    type: "document",
    content: NARRATIVE_HTML,
    properties: { title: "Spring launch narrative", category: "product" },
  });

  const canvas = await createDocument({
    type: "canvas",
    content: buildCanvasContent(),
    properties: { title: "Launch story map", category: "design" },
  });

  const EMPTY_BODY = "<p></p>";

  const roadmap = await createDocument({
    type: "database",
    content: EMPTY_BODY,
    properties: {
      title: ROADMAP.title,
      category: ROADMAP.category,
      _databaseViews: JSON.stringify({ viewIds: [KANBAN_VIEW_ID] }),
      _kanban: JSON.stringify(ROADMAP.kanban),
    },
  });

  for (const row of ROADMAP.rows) {
    await createDocument({
      type: "record",
      content: EMPTY_BODY,
      parentId: roadmap.id,
      properties: { ...row },
    });
  }

  const byTitle = new Map<string, string>([
    ["Spring launch narrative", narrative.id],
    ["Launch story map", canvas.id],
    [ROADMAP.title, roadmap.id],
  ]);
  for (const page of PAGES.filter((page) => !page.parent)) {
    const created = await createDocument({
      type: "document",
      content: `<h1>${page.title}</h1><p>${page.body}</p>`,
      properties: { title: page.title, category: page.category },
    });
    byTitle.set(page.title, created.id);
  }
  for (const page of PAGES.filter((page) => page.parent)) {
    const parentId = byTitle.get(page.parent as string);
    if (!parentId) throw new Error(`unknown parent "${page.parent}" for "${page.title}"`);
    const created = await createDocument({
      type: "document",
      content: `<h1>${page.title}</h1><p>${page.body}</p>`,
      parentId,
      properties: { title: page.title, category: page.category },
    });
    byTitle.set(page.title, created.id);
  }

  await featureOnHome(api, space.id, byTitle);
  await joinCollaborators(space.id, narrative.id);

  for (const title of ["Northstar 2026", "Vektor design language"]) {
    const id = byTitle.get(title);
    if (!id) throw new Error(`expected "${title}" to have been created`);
    expanded.push(id);
  }
  expanded.push(narrative.id);

  return {
    space: space.slug,
    narrative: narrative.slug,
    canvas: canvas.slug,
    roadmap: roadmap.slug,
    roadmapId: roadmap.id,
    expanded,
  };
}

async function buildClient(): Promise<void> {
  const build = Bun.spawn(["bun", "./scripts/build-web.ts"], {
    cwd: APP_DIR,
    stdout: "ignore",
    stderr: "inherit",
  });
  if ((await build.exited) !== 0) throw new Error("web build failed");
  await import("#build");
}

function primeBrowser(state: {
  theme: Theme;
  themeKey: string;
  tourKey: string;
  expanded: string[];
  roadmapViewKey: string;
  roadmapView: string;
}): void {
  try {
    localStorage.setItem(state.themeKey, state.theme);
    localStorage.setItem("wiki-expanded-items", JSON.stringify(state.expanded));
    localStorage.setItem(state.roadmapViewKey, JSON.stringify(state.roadmapView));
    localStorage.setItem(state.tourKey, "true");
  } catch {}
  document.documentElement.setAttribute("data-theme", state.theme);
}

async function capture(browser: Browser, seeded: Seeded, theme: Theme): Promise<void> {
  const context = await browser.newContext({
    baseURL: testBaseUrl(PORT),
    viewport: VIEWPORT,
    deviceScaleFactor: SCALE,
    colorScheme: theme,
    locale: "en-US",
    timezoneId: "UTC",
    reducedMotion: "reduce",
  });
  await context.addInitScript(primeBrowser, {
    theme,
    themeKey: THEME_STORAGE_KEY,
    tourKey: ORGANIZATION_TOUR_KEY,
    expanded: seeded.expanded,
    roadmapViewKey: `database-view:${seeded.roadmapId}`,
    roadmapView: KANBAN_VIEW_ID,
  });

  await context.route(/\/api\/v1\/users\?id=/, (route) => {
    const id = new URL(route.request().url()).searchParams.get("id");
    const collaborator = COLLABORATORS.find((c) => c.id === id);
    if (!collaborator) return route.continue();
    return route.fulfill({
      json: { id: collaborator.id, name: collaborator.name, image: null },
    });
  });

  const page = await context.newPage();

  for (const shot of SHOTS) {
    await page.goto(shot.path(seeded));
    await page
      .locator("nav")
      .getByText("Positioning principles")
      .first()
      .waitFor({ state: "visible", timeout: 30_000 });
    await page.locator(shot.ready).first().waitFor({ state: "visible", timeout: 30_000 });
    await page.evaluate(() => document.fonts.ready);
    if (shot.settleMs) await page.waitForTimeout(shot.settleMs);
    if (shot.prepare) {
      await shot.prepare(page);
      await page.waitForTimeout(600);
    }

    const png = await page.screenshot({ animations: "disabled", caret: "hide" });
    const webp = transform(png, { w: 0, h: 0, format: "webp", quality: QUALITY });
    const file = `${shot.name}-${theme}.webp`;
    await Bun.write(`${OUT_DIR}/${file}`, webp);
    console.log(`  ${file}  (${Math.round(webp.length / 1024)} KB)`);

    if (shot.after) await shot.after(page);
  }

  await context.close();
}

if (!existsSync(OUT_DIR)) {
  throw new Error(
    `website image directory not found: ${OUT_DIR}\n` +
      "Check the website out beside this repo, or set VEKTOR_WEBSITE_IMAGES.",
  );
}

const baseUrl = testBaseUrl(PORT);

if (process.env.VEKTOR_SKIP_BUILD !== "1") {
  console.log("building client…");
  await buildClient();
}

const server = startTestServer(PORT, {
  VEKTOR_NO_AUTH: "1",
  VEKTOR_IN_MEMORY_DB: "1",
  VEKTOR_SITE_URL: baseUrl,
  VEKTOR_API_URL: baseUrl,
  VEKTOR_AI_PROVIDER: "anthropic",
  VEKTOR_AI_MODEL: "claude-sonnet-5-5",
  VEKTOR_AI_API_KEY: "screenshot-placeholder",
});
const stop = () => {
  try {
    server.kill();
  } catch {}
};
process.on("exit", stop);
process.on("SIGINT", () => {
  stop();
  process.exit(130);
});

await waitForServer(baseUrl, 60_000);
console.log("seeding…");
const seeded = await seed(baseUrl);

const browser = await chromium.launch();
for (const theme of THEMES) {
  await capture(browser, seeded, theme);
}
await browser.close();
stop();

console.log(`\nwrote ${SHOTS.length * THEMES.length} screenshots to ${OUT_DIR}`);
process.exit(0);
