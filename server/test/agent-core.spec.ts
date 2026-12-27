import {
  type AgentEvent,
  type AgentFetch,
  type AgentResult,
  type AgentSession,
  type ChatMessage,
  createAgent,
} from "@vektorapp/agent";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createAgentHost } from "#agent/agent.ts";
import { prepareVektorTurn, vektorWorkspace } from "#agent/setup.ts";
import { fetchApiByUrl } from "#agent/toolkit/api.ts";
import { callTool } from "#agent/tools/index.ts";
import { getNativeExec } from "#services/bun/native.ts";
import { minimalPdf } from "./helpers/pdf.ts";
import { services } from "./helpers/services.ts";

const provider = {
  provider: "ollama" as const,
  baseUrl: "http://model.test",
  model: "test",
};

const config = {
  fetch: services.fetch,
  pdf: services.pdf,
  fetchApi: fetchApiByUrl,
  apiUrl: "http://vektor.test",
  spaceId: "space",
  jobToken: "token",
};

type Respond = (url: string, init?: RequestInit) => Response | Promise<Response>;

/** Every turn first lists the space's databases; `respond` sees the other requests. */
function stubApi(respond: Respond): void {
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    return new URL(url).searchParams.get("type") === "database"
      ? Response.json({ documents: [] })
      : respond(url, init);
  });
}

function openSession(): Promise<AgentSession> {
  const workspace = vektorWorkspace(
    { current: config },
    {
      fetch: services.fetch,
      vm: getNativeExec,
      host: createAgentHost(services),
      userId: null,
      integrationCommands: [],
    },
  );
  return createAgent({
    provider,
    instructions: "",
    tools: [],
    fetch: services.fetch,
    workspace,
  }).session();
}

type ModelRequest = {
  messages: Array<{ role: string; content: string; images?: string[] }>;
  tools: Array<{ function: { name: string } }>;
};

/** Runs a turn in which the model makes the given call, if any, and then says "Done.". */
async function runTurn(options: {
  prompt: string;
  session?: AgentSession;
  documentId?: string;
  call?: { name: string; args: unknown };
}): Promise<AgentResult & { requests: ModelRequest[]; events: AgentEvent[] }> {
  const requests: ModelRequest[] = [];
  const events: AgentEvent[] = [];
  const { name, args } = options.call ?? {};
  const replies: object[] = [{ content: "Done." }];
  if (name) replies.unshift({ tool_calls: [{ function: { name, arguments: args } }] });
  const model: AgentFetch = async (_url, init) => {
    requests.push(JSON.parse(String(init.body)) as ModelRequest);
    return new Response(JSON.stringify({ message: replies.shift(), done: true }));
  };

  const messages: ChatMessage[] = [{ role: "user", content: options.prompt }];
  const turn = await prepareVektorTurn({
    config: { ...config, documentId: options.documentId },
    canRunScripts: true,
    imageProvider: null,
    mcpTools: [],
    connectOffers: [],
    askApproval: null,
    messages,
  });
  const session = options.session ?? (await openSession());
  const result = await session.prompt(messages, {
    ...turn,
    fetch: model,
    onEvent: (event) => void events.push(event),
  });
  return { ...result, requests, events };
}

const toolResults = (events: AgentEvent[]) =>
  events.filter((event) => event.type === "tool_result");

describe("Vektor's agent", () => {
  beforeEach(() => {
    stubApi((url) => {
      throw new Error(`Unexpected request: ${url}`);
    });
  });

  it("tells the model that locked documents are readonly", async () => {
    for (const type of ["document", "workflow-run"]) {
      stubApi(() => Response.json({ document: { type, readonly: true } }));
      const { requests } = await runTurn({
        prompt: "Edit this document",
        documentId: "doc-1",
      });
      const messages = requests[0]?.messages ?? [];
      expect(messages[0]?.content).not.toContain("## Current document");
      expect(messages.at(-1)?.content).toContain("The current document is read-only");
      expect(messages.at(-1)?.content).not.toContain("## Editing the current document");
    }
  });

  it("maps workflow history filters and pagination to the list API contract", async () => {
    const originalFetch = globalThis.fetch;
    let requestUrl = "";
    globalThis.fetch = async (input) => {
      requestUrl = String(input);
      return Response.json({ runs: [], limit: 5, nextCursor: null });
    };

    try {
      await callTool(
        {
          fetchApi: fetchApiByUrl,
          apiUrl: "http://vektor.test",
          spaceId: "space",
          jobToken: "token",
        },
        "workflow_runs",
        {
          documentId: "doc-1",
          sourceExtensionId: "extension-1",
          limit: 5,
          cursor: "cursor-1",
        },
      );
    } finally {
      globalThis.fetch = originalFetch;
    }

    expect(requestUrl).toBe(
      "http://vektor.test/api/v1/spaces/space/workflows/runs?filterDocumentId=doc-1&sourceExtensionId=extension-1&limit=5&cursor=cursor-1",
    );
  });

  it("advertises and directly executes Vektor MCP tools", async () => {
    const apiRequests: Array<{ url: string; init?: RequestInit }> = [];
    stubApi((url, init) => {
      const document = {
        id: "doc-1",
        slug: "doc-1",
        type: "document",
        content: "",
        properties: { title: "Doc", status: "open" },
        parentId: null,
        updatedAt: "2026-10-01T00:00:00.000Z",
      };
      if (!url.includes("/search")) return Response.json({ document });
      apiRequests.push({ url, init });
      return Response.json({ results: [document], nextCursor: null });
    });
    const { requests } = await runTurn({
      prompt: "List documents",
      documentId: "doc-1",
      call: { name: "search_documents", args: { limit: 5 } },
    });

    const names = requests[0]?.tools.map((tool) => tool.function.name);
    expect(names?.slice(0, 4)).toEqual(["javascript", "bash", "recipes", "web_search"]);
    expect(names).toContain("get_current_document");
    expect(names).toContain("run_workflow");
    expect(names).toContain("start_subagent");
    expect(names).not.toContain("upload_artifact");
    expect(names).not.toContain("install_extension");
    expect(names).not.toContain("integration_api_request");
    expect(JSON.parse(requests[1]?.messages.at(-1)?.content ?? "")).toEqual({
      results: [
        {
          id: "doc-1",
          type: "document",
          updatedAt: "2026-10-01T00:00:00.000Z",
          properties: { title: "Doc" },
        },
      ],
      nextCursor: null,
    });
    expect(apiRequests.map(({ url }) => url)).toEqual([
      "http://vektor.test/api/v1/spaces/space/search?limit=5",
    ]);
    expect(new Headers(apiRequests[0]?.init?.headers).get("X-Job-Token")).toBe("token");
  });

  it("lets scripts call Vektor tools and save files they read", async () => {
    stubApi(() => new Response("hello", { headers: { "Content-Type": "text/plain" } }));
    const code = `
      const file = await vektor("read_file", { path: "44/44c9cc9f8c3f.txt" });
      return await readFile(file.savedTo);
    `;
    const { events } = await runTurn({
      prompt: "Read it",
      call: { name: "javascript", args: { code } },
    });
    expect(JSON.parse(toolResults(events)[0]?.content ?? "").result).toBe("hello");
  });

  it("keeps uploads available through the shell command", async () => {
    const originalFetch = globalThis.fetch;
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    globalThis.fetch = async (input, init) => {
      requests.push({ url: String(input), init });
      return new Response(JSON.stringify({ url: "/uploads/report.txt" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };
    const { bash } = (await openSession()).workspace;
    const filePath = bash.fs.resolvePath(bash.getCwd(), "report.txt");
    await bash.fs.writeFile(filePath, "report body", "utf8");

    try {
      const result = await bash.exec(
        "vektor upload report.txt -t text/plain -d document-1",
      );
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({ url: "/uploads/report.txt" });
    } finally {
      globalThis.fetch = originalFetch;
    }

    expect(requests).toHaveLength(1);
    const requested = new URL(String(requests[0]?.url));
    expect(requested.pathname).toBe("/api/v1/spaces/space/uploads");
    expect(requested.searchParams.get("filename")).toBe("report.txt");
    expect(requested.searchParams.get("referenceId")).toBe("document-1");
    const headers = new Headers(requests[0]?.init?.headers);
    expect(headers.get("content-type")).toBe("text/plain");
    expect(String(requests[0]?.init?.body)).toBe("report body");
  });

  it("reads an uploaded file into the workspace through the read_file tool", async () => {
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    stubApi((url, init) => {
      requests.push({ url, init });
      return new Response("# Resume\n\nresume body", {
        status: 200,
        headers: { "Content-Type": "text/markdown" },
      });
    });
    const session = await openSession();
    const { bash } = session.workspace;
    const { events } = await runTurn({
      session,
      prompt: "Review the uploaded resume",
      call: { name: "read_file", args: { path: "44/44c9cc9f8c3f.md" } },
    });

    const [output] = toolResults(events);
    expect(output?.isError).toBe(false);
    const result = JSON.parse(output?.content ?? "{}") as {
      path: string;
      savedTo: string;
      mimeType: string;
      size: number;
      preview: string;
    };
    expect(result.path).toBe("44/44c9cc9f8c3f.md");
    expect(result.savedTo.endsWith("uploads/44/44c9cc9f8c3f.md")).toBe(true);
    expect(result.mimeType).toBe("text/markdown");
    expect(result.size).toBe(21);
    expect(result.preview).toContain("resume body");
    expect(requests).toHaveLength(1);
    const requested = new URL(String(requests[0]?.url));
    expect(requested.pathname).toBe("/api/v1/spaces/space/uploads/44/44c9cc9f8c3f.md");
    expect(new Headers(requests[0]?.init?.headers).get("X-Job-Token")).toBe("token");

    const stored = await bash.fs.readFileBuffer(
      bash.fs.resolvePath(bash.getCwd(), "uploads/44/44c9cc9f8c3f.md"),
    );
    expect(new TextDecoder().decode(stored)).toContain("resume body");
  });

  it("returns upload bytes as base64 when read_file has no workspace", async () => {
    const originalFetch = globalThis.fetch;
    let requestUrl = "";
    globalThis.fetch = async (input) => {
      requestUrl = String(input);
      return new Response("file body", {
        status: 200,
        headers: { "Content-Type": "text/plain" },
      });
    };

    let result: unknown;
    try {
      result = await callTool(
        {
          fetchApi: fetchApiByUrl,
          apiUrl: "http://vektor.test",
          spaceId: "space",
          jobToken: "token",
        },
        "read_file",
        { path: "44/44c9cc9f8c3f.txt" },
      );
    } finally {
      globalThis.fetch = originalFetch;
    }

    expect(result).toEqual({
      path: "44/44c9cc9f8c3f.txt",
      mimeType: "text/plain",
      size: 9,
      base64: Buffer.from("file body").toString("base64"),
    });
    expect(requestUrl).toBe(
      "http://vektor.test/api/v1/spaces/space/uploads/44/44c9cc9f8c3f.txt",
    );
  });

  it("reads a PDF as an image result with extracted text in the workspace", async () => {
    const pdfBytes = minimalPdf([
      "BT /F1 24 Tf 72 720 Td (Resume of Max) Tj ET",
      "BT /F1 14 Tf 72 680 Td (Rust developer) Tj ET",
    ]);
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    stubApi((url, init) => {
      requests.push({ url, init });
      const { pathname } = new URL(url);
      if (pathname.endsWith("/uploads") && (init?.method ?? "GET") === "POST") {
        return Response.json({
          url: "/api/v1/spaces/space/uploads/aa/aabbccdd.png",
          key: "aa/aabbccdd.png",
        });
      }
      return new Response(pdfBytes, {
        status: 200,
        headers: { "Content-Type": "application/pdf" },
      });
    });
    const session = await openSession();
    const { bash } = session.workspace;
    const {
      events,
      messages,
      requests: modelRequests,
    } = await runTurn({
      session,
      prompt: "Review the CV",
      call: { name: "read_file", args: { path: "44/abcd1234ef56.pdf" } },
    });

    expect(modelRequests[1]?.messages.at(-1)?.images?.[0]).toMatch(/^iVBOR/);
    // The attachment key must point at the uploaded PNG render, not at
    // the PDF — chat history re-hydrates images from that key.
    const image = messages.find((message) => message.imageAttachments);
    expect(image?.imageAttachments?.[0]?.key).toBe("aa/aabbccdd.png");
    const [output] = toolResults(events);
    expect(output?.isError).toBe(false);
    expect(output?.content).toContain("Page 1 of 1 of 44/abcd1234ef56.pdf");
    expect(output?.content).toContain('"needsOcr":false');
    expect(output?.content).toContain("uploads/44/abcd1234ef56.pdf.md");
    // The text layer must not be pre-chewed into the tool result — the image is
    // the primary artifact and the full markdown lives in the workspace.
    expect(output?.content).not.toContain("Resume of Max");

    const storedPdf = await bash.fs.readFileBuffer(
      bash.fs.resolvePath(bash.getCwd(), "uploads/44/abcd1234ef56.pdf"),
    );
    expect([...storedPdf.slice(0, 4)]).toEqual([...pdfBytes.slice(0, 4)]);
    const storedMarkdown = await bash.fs.readFile(
      bash.fs.resolvePath(bash.getCwd(), "uploads/44/abcd1234ef56.pdf.md"),
      "utf8",
    );
    expect(storedMarkdown).toContain("Resume of Max");

    const uploadRequest = requests.find(
      ({ url, init }) =>
        new URL(url).pathname.endsWith("/uploads") && (init?.method ?? "GET") === "POST",
    );
    expect(uploadRequest).toBeDefined();
    expect(new Headers(uploadRequest?.init?.headers).get("content-type")).toBe(
      "image/png",
    );
  });

  it("drops image attachments whose bytes are not the claimed media type", async () => {
    const { blobs } = await import("#files/blobs.ts");
    const { hydrateMessageImages } = await import("#chat/history.ts");
    const pdfBytes = Buffer.from(minimalPdf(["BT /F1 12 Tf 72 700 Td (x) Tj ET"]));
    const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const spaceId = `space_hydrate_${Date.now()}`;
    await blobs.put(spaceId, "d0/old.pdf", pdfBytes);
    await blobs.put(spaceId, "d0/good.png", pngSignature);

    const hydrated = await hydrateMessageImages(spaceId, [
      {
        role: "user",
        content: "stale render keyed at the pdf itself",
        imageAttachments: [{ key: "d0/old.pdf", mediaType: "image/png" }],
      },
      {
        role: "user",
        content: "real image",
        imageAttachments: [{ key: "d0/good.png", mediaType: "image/png" }],
      },
    ]);

    expect(hydrated[0]?.images).toEqual([]);
    expect(hydrated[1]?.images?.[0]?.mediaType).toBe("image/png");
  });

  it("keeps extension installation available through the shell command", async () => {
    const originalFetch = globalThis.fetch;
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    globalThis.fetch = async (input, init) => {
      requests.push({ url: String(input), init });
      return new Response(JSON.stringify({ id: "test-extension" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };
    const { bash } = (await openSession()).workspace;

    try {
      expect((await bash.exec("vektor extension init test-extension")).exitCode).toBe(0);
      expect(
        (
          await bash.exec(
            "cd test-extension && zip ../test-extension.zip manifest.json app",
          )
        ).exitCode,
      ).toBe(0);
      const result = await bash.exec("vektor extension install test-extension.zip");
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({ id: "test-extension" });
    } finally {
      globalThis.fetch = originalFetch;
    }

    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe("http://vektor.test/api/v1/spaces/space/extensions");
    const form = requests[0]?.init?.body as FormData;
    const extensionFile = form.get("file") as File;
    expect(extensionFile.name).toBe("test-extension.zip");
    expect(extensionFile.type).toBe("application/zip");
  });
});
