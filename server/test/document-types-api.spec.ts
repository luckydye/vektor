import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createApiRequest,
  startTestServer,
  type TestServerProcess,
  testBaseUrl,
  waitForServer,
} from "./helpers/server.ts";

const PORT = 7597;
const BASE_URL = testBaseUrl(PORT);
const apiRequest = createApiRequest(BASE_URL);

let serverProcess: TestServerProcess;
let spaceId: string;

const documentPath = (id: string) => `/api/v1/spaces/${spaceId}/documents/${id}`;

function send(method: string, path: string, body?: unknown): Promise<Response> {
  return apiRequest(path, {
    method,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function json(response: Response | Promise<Response>, status = 200) {
  const answer = await response;
  const text = await answer.text();
  expect(answer.status, text).toBe(status);
  return JSON.parse(text);
}

async function createSpace(name: string, preferences?: Record<string, string>) {
  const slug = name.toLowerCase().replaceAll(" ", "-");
  const { space } = await json(send("POST", "/api/v1/spaces", { name, slug }), 201);
  if (preferences) {
    await json(send("PATCH", `/api/v1/spaces/${space.id}`, { preferences }));
  }
  return space.id as string;
}

async function create(body: Record<string, unknown>): Promise<string> {
  const created = await json(
    send("POST", `/api/v1/spaces/${spaceId}/documents`, body),
    201,
  );
  return created.document.id;
}

async function read(id: string) {
  return (await json(apiRequest(documentPath(id)))).document;
}

async function readText(id: string): Promise<string> {
  const response = await apiRequest(documentPath(id), {
    headers: { Accept: "text/markdown" },
  });
  expect(response.status).toBe(200);
  return response.text();
}

beforeAll(async () => {
  serverProcess = startTestServer(PORT, {
    VEKTOR_NO_AUTH: "1",
    VEKTOR_IN_MEMORY_DB: "1",
    VEKTOR_API_ONLY: "1",
    AUTH_SECRET: "test-secret-for-document-types",
  });
  await waitForServer(BASE_URL);
  spaceId = await createSpace("Document Types", {
    workflowCreationEnabled: "true",
    repositoryCreationEnabled: "true",
  });
});

afterAll(() => {
  serverProcess?.kill();
});

describe("document", () => {
  it("is written as markdown or HTML and read back as either", async () => {
    const markdown = await create({
      content: "# Plan\n\nFirst step",
      contentType: "text/markdown",
    });
    const html = await create({ content: "<h1>Plan</h1><p>First step</p>" });
    for (const id of [markdown, html]) {
      const { content } = await read(id);
      expect(content).toContain("<h1>Plan</h1>");
      expect(content).toContain("<p>First step</p>");
      const text = await readText(id);
      expect(text).toContain("# Plan");
      expect(text).toContain("First step");
    }
  });

  it("is replaced as a whole", async () => {
    const id = await create({ content: "<p>before</p>" });
    await json(send("PUT", documentPath(id), { content: "<p>after</p>" }));
    expect((await read(id)).content).toBe("<p>after</p>");
  });

  it("is edited line by line", async () => {
    const id = await create({ content: "<h1>Title</h1>\n<p>one</p>\n<p>two</p>" });
    const operations = [
      { op: "replace", range: "2", content: "<p>changed</p>" },
      { op: "insert", line: "$", content: "<p>three</p>" },
    ];
    await json(send("POST", `${documentPath(id)}/edit`, { operations }));
    const { content } = await read(id);
    expect(content.match(/<p>.*?<\/p>/g)).toEqual([
      "<p>changed</p>",
      "<p>two</p>",
      "<p>three</p>",
    ]);
  });

  it("never stores a script, however it is written", async () => {
    const script = "<p>safe</p><script>alert(1)</script>";
    const id = await create({ content: script });
    expect((await read(id)).content).not.toContain("script");
    await json(send("PUT", documentPath(id), { content: script }));
    expect((await read(id)).content).not.toContain("script");
    const operations = [{ op: "insert", line: "$", content: script }];
    await json(send("POST", `${documentPath(id)}/edit`, { operations }));
    expect((await read(id)).content).not.toContain("script");
  });
});

describe("canvas", () => {
  const note = (id: string, text: string) => ({
    id,
    type: "note",
    frame: { x: 0, y: 0, width: 240, height: 150, rotation: 0 },
    style: { color: "#fef3c7" },
    data: { text },
    updatedAt: 1,
  });
  const canvas = (...shapes: unknown[]) =>
    JSON.stringify({ version: 1, shapes, strokes: [] });

  async function texts(id: string): Promise<Record<string, string>> {
    const { shapes } = JSON.parse((await read(id)).content);
    return Object.fromEntries(
      shapes.map((shape: { id: string; data: { text: string } }) => [
        shape.id,
        shape.data.text,
      ]),
    );
  }

  async function draw(id: string, operations: unknown[]) {
    const response = await apiRequest(`${documentPath(id)}/canvas/lines`, {
      method: "POST",
      body: operations
        .map((operation, seq) => JSON.stringify({ seq, operation }))
        .join("\n"),
    });
    expect(response.status).toBe(200);
    const lines = (await response.text()).trim().split("\n");
    return lines.map((line) => JSON.parse(line)).filter((line) => "seq" in line);
  }

  it("is written as shapes and read back as shapes or elements", async () => {
    const id = await create({ type: "canvas", content: canvas(note("a", "hello")) });
    expect(await texts(id)).toEqual({ a: "hello" });
    const { elements } = await json(apiRequest(`${documentPath(id)}/canvas`));
    expect(elements).toHaveLength(1);
    expect(elements[0]).toMatchObject({ id: "a", x: 0, y: 0, w: 240, h: 150 });
  });

  it("is replaced as a whole", async () => {
    const id = await create({
      type: "canvas",
      content: canvas(note("a", "old"), note("b", "gone")),
    });
    const content = canvas(note("a", "new"), note("c", "added"));
    await json(send("PUT", documentPath(id), { content }));
    expect(await texts(id)).toEqual({ a: "new", c: "added" });
    expect((await send("PUT", documentPath(id), { content: "not json" })).status).toBe(
      400,
    );
    expect(await texts(id)).toEqual({ a: "new", c: "added" });
  });

  it("is edited one operation at a time", async () => {
    const id = await create({ type: "canvas", content: canvas(note("a", "hello")) });
    const results = await draw(id, [
      { op: "add", type: "rect", id: "box", x: 400, y: 0, w: 200, h: 100, text: "new" },
      { op: "patch", id: "missing", text: "nobody" },
      { op: "patch", id: "box", text: "changed" },
      { op: "delete", ids: ["a"] },
    ]);
    expect(results.map((result) => result.ok)).toEqual([true, false, true, true]);
    expect(await texts(id)).toEqual({ box: "changed" });
  });
});

describe("database and its records", () => {
  const schema = {
    columns: [
      { name: "status", label: "status", type: "text" },
      { name: "owner", label: "owner", type: "text" },
    ],
  };

  async function database(): Promise<string> {
    return create({
      type: "database",
      content: "",
      properties: { title: "Tasks", _schema: JSON.stringify(schema) },
    });
  }

  function record(parentId: string, title: string, status: string): Promise<string> {
    return create({
      type: "record",
      content: `<p>About ${title}</p>`,
      parentId,
      properties: { title, status },
    });
  }

  async function rows(databaseId: string) {
    const { documents } = await json(
      apiRequest(`/api/v1/spaces/${spaceId}/documents?parentId=${databaseId}`),
    );
    return documents as {
      id: string;
      type: string;
      properties: Record<string, string>;
    }[];
  }

  it("keeps its columns and lists the records written to it", async () => {
    const id = await database();
    const first = await record(id, "Write tests", "open");
    const second = await record(id, "Ship it", "blocked");
    await create({ content: "<p>elsewhere</p>" });

    const stored = await read(id);
    expect(stored.type).toBe("database");
    expect(JSON.parse(stored.properties._schema)).toEqual(schema);
    const listed = await rows(id);
    expect(listed.every((row) => row.type === "record")).toBe(true);
    expect(
      Object.fromEntries(listed.map((row) => [row.id, row.properties.status])),
    ).toEqual({ [first]: "open", [second]: "blocked" });
  });

  it("edits a record's cells and its content independently", async () => {
    const id = await record(await database(), "Write tests", "open");
    await json(send("PATCH", documentPath(id), { properties: { status: "done" } }));
    await json(send("PUT", documentPath(id), { content: "<p>first</p>" }));
    const operations = [{ op: "sub", pattern: "first", replacement: "second" }];
    await json(send("POST", `${documentPath(id)}/edit`, { operations }));

    const stored = await read(id);
    expect(stored.content).toBe("<p>second</p>");
    expect(stored.properties).toMatchObject({ title: "Write tests", status: "done" });

    await json(send("PATCH", documentPath(id), { properties: { status: null } }));
    expect((await read(id)).properties).not.toHaveProperty("status");
  });

  it("renames a column on every record", async () => {
    const id = await database();
    await record(id, "Write tests", "open");
    await record(id, "Ship it", "blocked");
    const rename = (from: string, to: string) =>
      send("POST", `${documentPath(id)}/columns/rename`, { from, to });
    await json(rename("status", "state"));
    expect((await rename("state", "owner")).status).toBe(409);

    const { columns } = JSON.parse((await read(id)).properties._schema);
    expect(columns.map((column: { name: string }) => column.name)).toEqual([
      "state",
      "owner",
    ]);
    const properties = (await rows(id)).map((row) => row.properties);
    expect(properties.map((row) => row.state).sort()).toEqual(["blocked", "open"]);
    expect(properties.some((row) => "status" in row)).toBe(false);
  });
});

describe("workflow and its runs", () => {
  const source = (word: string) =>
    `const small = 1 < 2 && "<b>";\nreturn { word: "${word}", small };`;

  it("keeps its source exactly through write, replace and edit", async () => {
    const id = await create({ type: "workflow", content: source("one") });
    expect((await read(id)).content).toBe(source("one"));
    expect(await readText(id)).toBe(source("one"));

    await json(send("PUT", documentPath(id), { content: source("two") }));
    expect((await read(id)).content).toBe(source("two"));

    const operations = [{ op: "sub", pattern: '"two"', replacement: '"three"' }];
    await json(send("POST", `${documentPath(id)}/edit`, { operations }));
    expect((await read(id)).content).toBe(source("three"));
  });

  it("produces runs that are read as runs, not as documents", async () => {
    const id = await create({ type: "workflow", content: source("one") });
    await json(send("PUT", documentPath(id), { content: source("two") }));
    const runs = `/api/v1/spaces/${spaceId}/workflows/runs`;
    const { runId } = await json(send("POST", runs, { documentId: id }), 202);

    const run = await json(apiRequest(`${runs}/${runId}?wait=50`));
    expect(run).toMatchObject({ documentId: id, status: "completed", error: null });
    expect(await json(apiRequest(run.resultArtifact.url))).toEqual({
      word: "two",
      small: "<b>",
    });
    expect((await apiRequest(documentPath(runId))).status).toBe(404);
  }, 60_000);
});

describe("repository", () => {
  const blob = (id: string, path: string) =>
    apiRequest(`${documentPath(id)}/git?view=blob&path=${encodeURIComponent(path)}`);
  const commit = (id: string, body: Record<string, unknown>) =>
    send("POST", `${documentPath(id)}/git`, body);

  it("is written, read and edited as commits", async () => {
    const id = await create({
      type: "repository",
      content: "",
      properties: { title: "Site" },
    });
    expect(await json(apiRequest(`${documentPath(id)}/git`))).toMatchObject({
      empty: true,
      head: null,
    });

    const first = await json(
      commit(id, {
        message: "Add the site",
        files: [
          { path: "index.html", content: "<h1>One</h1>\n" },
          { path: "docs/old.md", content: "old\n" },
        ],
      }),
    );
    expect((await json(blob(id, "index.html"))).text).toBe("<h1>One</h1>\n");

    const second = await json(
      commit(id, {
        message: "Change the site",
        parent: first.commit,
        files: [
          { path: "index.html", content: "<h1>Two</h1>\n" },
          { path: "docs/old.md", delete: true },
        ],
      }),
    );
    expect(second.parent).toBe(first.commit);
    expect((await json(blob(id, "index.html"))).text).toBe("<h1>Two</h1>\n");
    expect((await blob(id, "docs/old.md")).status).toBe(404);
    const { commits } = await json(apiRequest(`${documentPath(id)}/git?view=log`));
    expect(commits.map((entry: { subject: string }) => entry.subject)).toEqual([
      "Change the site",
      "Add the site",
    ]);

    const stale = await commit(id, {
      message: "From an old checkout",
      parent: first.commit,
      files: [{ path: "index.html", content: "lost update" }],
    });
    expect(stale.status).toBe(409);
    expect((await json(blob(id, "index.html"))).text).toBe("<h1>Two</h1>\n");
  }, 30_000);
});

describe("every type", () => {
  const types = [
    { type: "document", content: "<p>text</p>" },
    { type: "canvas", content: JSON.stringify({ version: 1, shapes: [], strokes: [] }) },
    { type: "database", content: "" },
    { type: "record", content: "<p>text</p>" },
    { type: "workflow", content: "return {};" },
    { type: "repository", content: "" },
  ];

  it.each(
    types,
  )("$type can be renamed, archived, restored and deleted", async (input) => {
    const id = await create({ ...input, properties: { title: "Before" } });
    await json(send("PATCH", documentPath(id), { properties: { title: "After" } }));
    const { content } = await read(id);

    await json(send("DELETE", documentPath(id)));
    expect((await read(id)).archived).toBe(true);
    await json(send("PUT", documentPath(id), { restore: true }));
    const restored = await read(id);
    expect(restored).toMatchObject({ type: input.type, archived: false, content });
    expect(restored.properties.title).toBe("After");

    await json(send("DELETE", `${documentPath(id)}?permanent=true`));
    expect((await apiRequest(documentPath(id))).status).toBe(404);
  });

  it.each(types)("$type refuses writes while it is readonly", async (input) => {
    const id = await create({ ...input, readonly: true });
    const { content } = await read(id);
    const operations = [{ op: "insert", line: "$", content: "sneaked in" }];
    for (const refused of [
      await send("PUT", documentPath(id), { content: input.content }),
      await send("POST", `${documentPath(id)}/edit`, { operations }),
    ]) {
      expect(refused.status).toBe(403);
    }
    expect((await read(id)).content).toBe(content);
  });

  it("allows workflows and repositories only where the space enables them", async () => {
    const plain = await createSpace("Plain Space");
    for (const { type, content } of types) {
      const response = await send("POST", `/api/v1/spaces/${plain}/documents`, {
        type,
        content,
      });
      const optIn = type === "workflow" || type === "repository";
      expect(response.status, type).toBe(optIn ? 403 : 201);
    }
  });
});
