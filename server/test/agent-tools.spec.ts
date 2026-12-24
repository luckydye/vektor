import { isToolImage, ToolFailure, type ToolImage } from "@vektorapp/agent";
import { Bash } from "just-bash";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createJobToken } from "#acl/jobToken.ts";
import { botPrincipal } from "#acl/permissions.ts";
import { StreamedCanvasEdit } from "#agent/canvas/streamedEdit.ts";
import { fetchApiByUrl } from "#agent/toolkit/api.ts";
import type { ToolConfig } from "#agent/toolkit/config.ts";
import { bashCommands } from "#agent/tools/bash.ts";
import { callTool } from "#agent/tools/index.ts";
import {
  createApiRequest,
  startTestServer,
  type TestServerProcess,
  testBaseUrl,
  waitForServer,
} from "./helpers/server.ts";

const PORT = 7598;
const BASE_URL = testBaseUrl(PORT);
const SECRET = "test-secret-for-agent-tools";
const apiRequest = createApiRequest(BASE_URL);

let serverProcess: TestServerProcess;
let config: ToolConfig;

// biome-ignore lint/suspicious/noExplicitAny: tool results are untyped JSON
async function call(name: string, args: object = {}, as = config): Promise<any> {
  return await callTool(as, name, args);
}

async function create(args: object): Promise<string> {
  return (await call("write_document", args)).document.id;
}

const texts = (canvas: { elements: Array<{ text?: string }> }) =>
  canvas.elements.map((element) => element.text).filter(Boolean);

beforeAll(async () => {
  process.env.AUTH_SECRET = SECRET;
  serverProcess = startTestServer(PORT, {
    VEKTOR_NO_AUTH: "1",
    VEKTOR_IN_MEMORY_DB: "1",
    VEKTOR_API_ONLY: "1",
    AUTH_SECRET: SECRET,
  });
  await waitForServer(BASE_URL);
  const response = await apiRequest("/api/v1/spaces", {
    method: "POST",
    body: JSON.stringify({ name: "Agent Tools", slug: "agent-tools" }),
  });
  const { space } = (await response.json()) as { space: { id: string } };
  await apiRequest(`/api/v1/spaces/${space.id}`, {
    method: "PATCH",
    body: JSON.stringify({
      preferences: {
        workflowCreationEnabled: "true",
        repositoryCreationEnabled: "true",
      },
    }),
  });
  config = {
    fetchApi: fetchApiByUrl,
    apiUrl: BASE_URL,
    spaceId: space.id,
    fetch: async () => {
      throw new Error("No tool here reaches outside the server");
    },
    pdf: { inspect: async () => null, renderPage: async () => null },
  };
});

afterAll(() => {
  serverProcess?.kill();
});

describe("documents", () => {
  it("writes, reads, edits, labels, finds and deletes one", async () => {
    const documentId = await create({
      title: "Harbour",
      content: "<p>One</p><p>Two</p>",
    });
    await call("edit_document", {
      documentId,
      operations: [{ op: "replace", range: "2", content: "<p>Zwei</p>" }],
    });
    await call("update_document_properties", {
      documentId,
      properties: { Status: "Open" },
    });

    const { document } = await call("read_document", { documentId });
    expect(document.content).toContain("Zwei");
    expect(document.properties).toMatchObject({ title: "Harbour", Status: "Open" });
    const current = await call("get_current_document", {}, { ...config, documentId });
    expect(current.document.id).toBe(documentId);

    const found = await call("search_documents", {
      filters: [{ key: "Status", value: "open" }],
      properties: ["status"],
    });
    expect(found.results).toEqual([
      expect.objectContaining({
        id: documentId,
        properties: { title: "Harbour", Status: "Open" },
      }),
    ]);

    await call("write_document", { documentId, content: "<p>Replaced</p>" });
    await call("delete_document", { documentId, permanent: true });
    await expect(call("read_document", { documentId })).rejects.toThrow("404");
  });

  it("reads a database with its columns", async () => {
    const parentId = await create({ title: "Boats", type: "database", content: "" });
    const row = await create({ title: "Row", type: "record", content: "", parentId });
    await call("update_document_properties", {
      documentId: row,
      properties: { Mast: "2" },
    });

    const database = await call("read_document", { documentId: parentId });
    expect(database.columns).toEqual([expect.objectContaining({ name: "Mast" })]);
  });
});

describe("canvas", () => {
  const add = (text: string) => ({
    op: "add",
    type: "rect",
    x: 0,
    y: 0,
    w: 200,
    h: 80,
    text,
  });

  it("applies the operations that work and reports the others", async () => {
    const documentId = await create({ title: "Board", type: "canvas", content: "{}" });
    const edited = (await call("edit_canvas", {
      documentId,
      operations: [add("First"), { op: "delete", id: "missing" }, add("Second")],
    })) as ToolImage;

    expect(isToolImage(edited)).toBe(true);
    expect(edited.meta).toMatchObject({ ok: false, applied: 2, failed: 1 });
    expect(edited.meta).toMatchObject({ errors: [{ line: 2 }] });
    expect(texts(await call("read_canvas", { documentId }))).toEqual(["First", "Second"]);

    const viewed = await call("view_canvas", { documentId, ids: true });
    expect(isToolImage(viewed)).toBe(true);
    const stored = await call("read_file", { path: viewed.key });
    expect(stored.data).toBe(viewed.data);
  });

  it("applies operations while the arguments are still being written", async () => {
    const documentId = await create({ title: "Live", type: "canvas", content: "{}" });
    const args = JSON.stringify({ documentId, operations: [add("Early"), add("Late")] });
    const split = args.indexOf(',{"op"');

    const edit = new StreamedCanvasEdit(config);
    edit.push(args.slice(0, split));
    await expect
      .poll(async () => texts(await call("read_canvas", { documentId })))
      .toEqual(["Early"]);
    edit.push(args.slice(split));
    expect(await edit.finish(args)).toMatchObject({ meta: { ok: true, applied: 2 } });
    expect(texts(await call("read_canvas", { documentId }))).toEqual(["Early", "Late"]);
  });

  it("applies arguments that arrive all at once, and fails with the summary", async () => {
    const documentId = await create({ title: "Late", type: "canvas", content: "{}" });
    const operations = [{ op: "delete", id: "missing" }];
    const failure = await new StreamedCanvasEdit(config)
      .finish(JSON.stringify({ documentId, operations, check: false }))
      .catch((error) => error);
    expect(failure).toBeInstanceOf(ToolFailure);
    expect(failure.result).toMatchObject({ ok: false, failed: 1 });
  });

  it("stops waiting when the canvas does not exist or the call is cancelled", async () => {
    const operations = [add("Nowhere")];
    const { errors } = await call("edit_canvas", { documentId: "missing", operations });
    expect(errors[0].error).toContain("404");

    const documentId = await create({ title: "Gone", type: "canvas", content: "{}" });
    const args = JSON.stringify({ documentId, operations });
    const edit = new StreamedCanvasEdit(config);
    edit.push(args.slice(0, -1));
    edit.cancel();
    await expect(edit.finish(args)).rejects.toBeInstanceOf(ToolFailure);
  });
});

describe("repositories", () => {
  it("commits files and reads them back", async () => {
    const documentId = await create({ title: "Site", type: "repository", content: "" });
    await call("commit_files", {
      documentId,
      message: "Start",
      files: [{ path: "index.html", content: "<h1>Hi</h1>" }],
    });
    const file = await call("read_repository", {
      documentId,
      view: "file",
      path: "index.html",
    });
    expect(JSON.stringify(file)).toContain("<h1>Hi</h1>");
    const log = await call("read_repository", { documentId, view: "log" });
    expect(JSON.stringify(log)).toContain("Start");
  });
});

describe("runs, schedules and triggers", () => {
  it("schedules a workflow and removes the schedule", async () => {
    const documentId = await create({
      title: "Nightly",
      type: "workflow",
      content: "return 1;",
    });
    await call("schedule_workflow", { documentId, cronExpression: "0 3 * * *" });
    const { schedules } = await call("list_workflow_schedules");
    expect(schedules).toHaveLength(1);
    await call("delete_workflow_schedule", { scheduleId: schedules[0].id });
    expect((await call("list_workflow_schedules")).schedules).toEqual([]);
    expect(await call("workflow_runs", { documentId, limit: 5 })).toMatchObject({
      runs: [],
    });
  });

  it("creates an agent trigger and removes it", async () => {
    await call("create_agent_trigger", {
      prompt: "Say hello",
      cronExpression: "0 9 * * 1",
      timezone: "Europe/Berlin",
    });
    const { triggers } = await call("list_agent_triggers");
    expect(triggers).toHaveLength(1);
    await call("delete_agent_trigger", { triggerId: triggers[0].id });
    expect((await call("list_agent_triggers")).triggers).toEqual([]);
  });

  it("lists the space's series and extensions", async () => {
    expect(await call("list_series")).toMatchObject({ series: expect.any(Array) });
    expect(await call("list_extensions")).toEqual({ extensions: [] });
  });
});

describe("bots", () => {
  it("offers bot management to bots, which the server still has to know", async () => {
    await expect(call("list_bots")).rejects.toThrow("not available in this context");
    const jobToken = createJobToken(config.spaceId, botPrincipal("none"), {
      app: "agent",
    });
    await expect(call("list_bots", {}, { ...config, jobToken })).rejects.toThrow("403");
  });
});

describe("the shell", () => {
  const shell = () =>
    new Bash({
      customCommands: bashCommands(
        { current: config },
        {
          userId: null,
          host: {
            reserveAITokens: async () => async () => {},
            runIntegrationCommand: async ({ command, args }) => ({
              stdout: `${command.providerId} ${args.join(" ")}\n`,
              stderr: "",
              exitCode: 0,
            }),
          },
          integrationCommands: [
            {
              extensionId: "e",
              providerId: "crm",
              name: "crm",
              jobId: "j",
              entry: "j.js",
            },
          ],
        },
      ),
    });

  it("commits a directory and uploads a file", async () => {
    const documentId = await create({ title: "Shell", type: "repository", content: "" });
    const bash = shell();
    await bash.exec(
      "mkdir -p site/css; echo Grüße > site/index.html; echo a{} > site/css/a.css",
    );
    const committed = await bash.exec(`vektor commit ${documentId} site -m Start`);
    expect(committed).toMatchObject({ stderr: "", exitCode: 0 });
    const path = "css/a.css";
    const file = await call("read_repository", { documentId, view: "file", path });
    expect(JSON.stringify(file)).toContain("a{}");

    const uploaded = await bash.exec("vektor upload site/index.html -t text/plain");
    const { key } = JSON.parse(uploaded.stdout);
    const { base64 } = await call("read_file", { path: key });
    expect(Buffer.from(base64, "base64").toString()).toBe("Grüße\n");
  });

  it("calls tools and integrations, and explains what went wrong", async () => {
    const bash = shell();
    expect(await bash.exec("vektor list_extensions")).toMatchObject({
      stdout: '{"extensions":[]}\n',
      exitCode: 0,
    });
    expect((await bash.exec("crm list deals")).stdout).toBe("crm list deals\n");
    expect(await bash.exec("vektor upload missing.txt")).toMatchObject({
      stderr: "vektor upload: missing.txt: No such file or directory\n",
      exitCode: 1,
    });
    const misused = await bash.exec("vektor commit");
    expect(misused.exitCode).toBe(2);
    expect(misused.stderr).toContain("usage: vektor commit");
    expect((await bash.exec("vektor nonsense")).exitCode).toBe(2);
    expect((await bash.exec("vektor commit --help")).stdout).toContain("--replace");
  });

  it("turns an HTML table into CSV", async () => {
    const bash = shell();
    const table =
      "<table><tr><th>Größe</th><th>B</th></tr><tr><td>1</td><td>x, y</td></tr></table>";
    await bash.exec(`echo '${table}' > t.html; html-to-csv t.html -o t.csv`);
    expect((await bash.exec("cat t.csv")).stdout).toContain('Größe,B\n1,"x, y"');
    expect((await bash.exec("cat t.html | html-table-to-csv")).stdout).toContain(
      "Größe,B",
    );
    expect((await bash.exec("echo no | html-to-csv")).exitCode).toBe(1);
  });
});
