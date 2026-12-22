import type { Bash } from "just-bash";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createAgentShell, runAgentPrompt } from "#agent/core.ts";
import {
  isOpenCodeZenClaudeModel,
  isOpenCodeZenGPTModel,
  isOpenCodeZenTextOnlyModel,
} from "#agent/model.ts";
import { callTool } from "#agent/tools.ts";
import {
  toAnthropicMessages,
  toAnthropicRequestBody,
  toOpenAIFinishReason,
} from "#ai/anthropic.ts";
import { toOpenAIResponsesInput } from "#ai/openaiCompatible.ts";
import type { ChatMessage } from "#ai/types.ts";
import { minimalPdf } from "./helpers/pdf.ts";
import { platform } from "./helpers/platform.ts";

const provider = {
  provider: "ollama" as const,
  baseUrl: "http://unused.invalid",
  model: "test",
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

describe("agent model loop", () => {
  beforeEach(() => {
    stubApi((url) => {
      throw new Error(`Unexpected request: ${url}`);
    });
  });

  it("routes Zen Claude models through the Anthropic-compatible endpoint", () => {
    expect(isOpenCodeZenClaudeModel("claude-sonnet-4-6")).toBe(true);
    expect(isOpenCodeZenClaudeModel("CLAUDE-OPUS-4-6")).toBe(true);
    expect(isOpenCodeZenClaudeModel("gpt-5.4")).toBe(false);
    expect(isOpenCodeZenGPTModel("gpt-5.4")).toBe(true);
    expect(isOpenCodeZenTextOnlyModel("glm-5.2")).toBe(true);
  });

  it("serializes image attachments as Anthropic image blocks", () => {
    const result = toAnthropicMessages([
      {
        role: "user",
        content: "What is shown?",
        images: [{ mediaType: "image/png", data: "iVBORw0KGgo=" }],
      },
    ]);

    expect(result.messages).toEqual([
      {
        role: "user",
        content: [
          { type: "text", text: "What is shown?" },
          {
            type: "image",
            source: {
              type: "base64",
              media_type: "image/png",
              data: "iVBORw0KGgo=",
            },
          },
        ],
      },
    ]);
  });

  it("uses automatic prompt caching for direct Anthropic proxy requests", () => {
    const body = toAnthropicRequestBody("claude-sonnet-4-6", {
      messages: [{ role: "user", content: "Hello" }],
    });

    expect(body.cache_control).toEqual({ type: "ephemeral" });
  });

  it("honours a caller-supplied output cap and otherwise defaults generously", () => {
    const explicit = toAnthropicRequestBody("claude-sonnet-4-6", {
      messages: [{ role: "user", content: "Hello" }],
      max_tokens: 64_000,
    });
    expect(explicit.max_tokens).toBe(64_000);

    const defaulted = toAnthropicRequestBody("claude-sonnet-4-6", {
      messages: [{ role: "user", content: "Hello" }],
    });
    expect(defaulted.max_tokens).toBe(32_000);

    const invalid = toAnthropicRequestBody("claude-sonnet-4-6", {
      messages: [{ role: "user", content: "Hello" }],
      max_tokens: 0,
    });
    expect(invalid.max_tokens).toBe(32_000);
  });

  it("forwards reasoning controls only when the caller sets them", () => {
    const tuned = toAnthropicRequestBody("claude-sonnet-4-6", {
      messages: [{ role: "user", content: "Hello" }],
      output_config: { effort: "low" },
      thinking: { type: "disabled" },
    });
    expect(tuned.output_config).toEqual({ effort: "low" });
    expect(tuned.thinking).toEqual({ type: "disabled" });

    const bare = toAnthropicRequestBody("claude-sonnet-4-6", {
      messages: [{ role: "user", content: "Hello" }],
    });
    expect(bare).not.toHaveProperty("output_config");
    expect(bare).not.toHaveProperty("thinking");
  });

  it("reports a clipped answer as length so callers can resume it", () => {
    expect(toOpenAIFinishReason("max_tokens")).toBe("length");
    expect(toOpenAIFinishReason("end_turn")).toBe("stop");
    expect(toOpenAIFinishReason("tool_use")).toBe("tool_calls");
    expect(toOpenAIFinishReason(undefined)).toBe("stop");
  });

  it("converts a resumed conversation into alternating Anthropic turns", () => {
    const body = toAnthropicRequestBody("claude-sonnet-4-6", {
      messages: [
        { role: "system", content: "Rate the page." },
        { role: "user", content: "<page>" },
        {
          role: "assistant",
          content: "**Bewertung**\n🟨 GELB\n\nspart heute Tonnen an Stre",
        },
        { role: "user", content: "Resume from where you stopped." },
      ],
    });

    expect(body.system).toBe("Rate the page.");
    expect(body.messages).toEqual([
      { role: "user", content: "<page>" },
      {
        role: "assistant",
        content: "**Bewertung**\n🟨 GELB\n\nspart heute Tonnen an Stre",
      },
      { role: "user", content: "Resume from where you stopped." },
    ]);
  });

  it("serializes GPT image attachments for the Responses API", () => {
    expect(
      toOpenAIResponsesInput([
        {
          role: "user",
          content: "What is shown?",
          images: [{ mediaType: "image/png", data: "iVBORw0KGgo=" }],
        },
      ]),
    ).toEqual([
      {
        role: "user",
        content: [
          { type: "input_text", text: "What is shown?" },
          {
            type: "input_image",
            image_url: "data:image/png;base64,iVBORw0KGgo=",
          },
        ],
      },
    ]);
  });

  it("retries an empty completion and executes the subsequent tool call", async () => {
    const responses: Array<{ message: ChatMessage; finishReason: string }> = [
      { message: { role: "assistant", content: null }, finishReason: "stop" },
      {
        message: {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "call-1",
              type: "function",
              function: {
                name: "bash",
                arguments: JSON.stringify({ command: "echo $((2 + 2))" }),
              },
            },
          ],
        },
        finishReason: "tool_calls",
      },
      {
        message: { role: "assistant", content: "The shell returned 4." },
        finishReason: "stop",
      },
    ];
    const commands: string[] = [];
    const events: string[] = [];
    const bash = {
      exec: async (command: string) => {
        commands.push(command);
        return { stdout: "4\n", stderr: "", exitCode: 0 };
      },
    } as unknown as Bash;

    const result = await runAgentPrompt({
      fetch: platform.fetch,
      pdf: platform.pdf,
      messages: [{ role: "user", content: "Add two and two" }],
      apiUrl: "http://unused.invalid",
      spaceId: "space",
      jobToken: "token",
      provider,
      bash,
      modelCaller: async (options) => {
        const response = responses.shift();
        if (!response) throw new Error("No mock model response remaining");
        if (response.message.content) {
          await options.onText?.(response.message.content);
        }
        return response;
      },
      onEvent: (event) => events.push(event.type),
    });

    expect(commands).toEqual(["echo $((2 + 2))"]);
    expect(events).toEqual(["status", "tool_call", "tool_result", "text"]);
    expect(result.content).toBe("The shell returned 4.");
  });

  it("fails visibly after repeated empty completions", async () => {
    const bash = {
      exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
    } as unknown as Bash;

    await expect(
      runAgentPrompt({
        fetch: platform.fetch,
        pdf: platform.pdf,
        messages: [{ role: "user", content: "Add two and two" }],
        apiUrl: "http://unused.invalid",
        spaceId: "space",
        jobToken: "token",
        provider,
        bash,
        modelCaller: async () => ({
          message: { role: "assistant", content: null },
          finishReason: "stop",
        }),
      }),
    ).rejects.toThrow("empty response 3 times");
  });

  it("writes and appends files through bash with quoted heredocs", async () => {
    const bash = createAgentShell(
      {
        current: {
          apiUrl: "http://unused.invalid",
          spaceId: "space",
          jobToken: "token",
        },
      },
      platform.fetch,
    );
    const initialContent = 'ablausd "aslnads"\n$HOME `oops`\n';
    const call = (id: string, command: string) => ({
      id,
      type: "function" as const,
      function: { name: "bash", arguments: JSON.stringify({ command }) },
    });
    const responses: Array<{ message: ChatMessage; finishReason: string }> = [
      {
        message: {
          role: "assistant",
          content: null,
          tool_calls: [
            call("write-1", `cat > asd.txt <<'EOF'\n${initialContent}EOF`),
            call("write-2", "cat >> asd.txt <<'EOF'\nemoji: 🧪\nEOF"),
          ],
        },
        finishReason: "tool_calls",
      },
      {
        message: { role: "assistant", content: "Done." },
        finishReason: "stop",
      },
    ];
    let callCount = 0;

    await runAgentPrompt({
      fetch: platform.fetch,
      pdf: platform.pdf,
      messages: [{ role: "user", content: "Write the file" }],
      apiUrl: "http://unused.invalid",
      spaceId: "space",
      jobToken: "token",
      provider,
      bash,
      modelCaller: async (options) => {
        if (callCount === 0) {
          const toolNames = (options.tools as Array<{ function: { name: string } }>).map(
            (tool) => tool.function.name,
          );
          expect(toolNames[0]).toBe("javascript");
          expect(toolNames).toContain("bash");
          expect(toolNames).toContain("search_documents");
          expect(toolNames).toContain("edit_document");
        }
        callCount += 1;
        const response = responses.shift();
        if (!response) throw new Error("No mock model response remaining");
        if (response.message.content) {
          await options.onText?.(response.message.content);
        }
        return response;
      },
    });

    const filePath = bash.fs.resolvePath(bash.getCwd(), "./asd.txt");
    expect(await bash.fs.readFile(filePath, "utf8")).toBe(`${initialContent}emoji: 🧪\n`);
  });

  it("tells the model that locked documents are readonly", async () => {
    for (const documentContext of [
      { documentType: "document", documentReadonly: true },
      { documentType: "workflow-run", documentReadonly: true },
    ]) {
      await runAgentPrompt({
        fetch: platform.fetch,
        pdf: platform.pdf,
        messages: [{ role: "user", content: "Edit this document" }],
        apiUrl: "http://unused.invalid",
        spaceId: "space",
        documentId: "doc-1",
        ...documentContext,
        jobToken: "token",
        provider,
        modelCaller: async (options) => {
          expect(options.messages[0]?.content).not.toContain("## Current document");
          expect(options.messages.at(-1)?.content).toContain(
            "The current document is read-only",
          );
          expect(options.messages.at(-1)?.content).not.toContain(
            "## Editing the current document",
          );
          return {
            message: { role: "assistant", content: "This document is read-only." },
            finishReason: "stop",
          };
        },
      });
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
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    stubApi((url, init) => {
      requests.push({ url, init });
      const document = {
        id: "doc-1",
        slug: "doc-1",
        type: "document",
        content: "",
        properties: { title: "Doc", status: "open" },
        parentId: null,
        updatedAt: "2026-10-01T00:00:00.000Z",
      };
      return new Response(JSON.stringify({ results: [document], nextCursor: null }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    const shellCommands: string[] = [];
    const bash = {
      exec: async (command: string) => {
        shellCommands.push(command);
        return { stdout: "", stderr: "", exitCode: 0 };
      },
    } as unknown as Bash;
    const responses: Array<{ message: ChatMessage; finishReason: string }> = [
      {
        message: {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "documents-1",
              type: "function",
              function: {
                name: "search_documents",
                arguments: JSON.stringify({ limit: 5 }),
              },
            },
          ],
        },
        finishReason: "tool_calls",
      },
      {
        message: { role: "assistant", content: "Found it." },
        finishReason: "stop",
      },
    ];
    let callCount = 0;

    await runAgentPrompt({
      fetch: platform.fetch,
      pdf: platform.pdf,
      messages: [{ role: "user", content: "List documents" }],
      apiUrl: "http://vektor.test",
      spaceId: "space",
      documentId: "doc-1",
      documentType: "html",
      documentReadonly: false,
      connectedProviders: [],
      jobToken: "token",
      provider,
      bash,
      modelCaller: async (options) => {
        const toolNames = (options.tools as Array<{ function: { name: string } }>).map(
          (tool) => tool.function.name,
        );
        if (callCount === 0) {
          expect(toolNames).toContain("get_current_document");
          expect(toolNames).toContain("run_workflow");
          expect(toolNames).not.toContain("upload_artifact");
          expect(toolNames).not.toContain("install_extension");
          expect(toolNames).not.toContain("integration_api_request");
        } else {
          expect(options.messages.at(-1)?.content).toBe(
            JSON.stringify({
              results: [
                {
                  id: "doc-1",
                  type: "document",
                  updatedAt: "2026-10-01T00:00:00.000Z",
                  properties: { title: "Doc" },
                },
              ],
              nextCursor: null,
            }),
          );
        }
        callCount += 1;
        const response = responses.shift();
        if (!response) throw new Error("No mock model response remaining");
        if (response.message.content) {
          await options.onText?.(response.message.content);
        }
        return response;
      },
    });

    expect(shellCommands).toEqual([]);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe(
      "http://vektor.test/api/v1/spaces/space/search?limit=5",
    );
    expect(new Headers(requests[0]?.init?.headers).get("X-Job-Token")).toBe("token");
  });

  it("rejects unknown tools instead of executing them as shell commands", async () => {
    const shellCommands: string[] = [];
    const bash = {
      exec: async (command: string) => {
        shellCommands.push(command);
        return { stdout: "", stderr: "", exitCode: 0 };
      },
    } as unknown as Bash;
    const responses: Array<{ message: ChatMessage; finishReason: string }> = [
      {
        message: {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "unknown-1",
              type: "function",
              function: {
                name: "js-exec",
                arguments: JSON.stringify({ code: "console.log('unexpected')" }),
              },
            },
          ],
        },
        finishReason: "tool_calls",
      },
      {
        message: { role: "assistant", content: "The requested tool is unavailable." },
        finishReason: "stop",
      },
    ];
    const toolResults: Array<{ content: string; isError: boolean }> = [];

    await runAgentPrompt({
      fetch: platform.fetch,
      pdf: platform.pdf,
      messages: [{ role: "user", content: "Run the legacy tool" }],
      apiUrl: "http://unused.invalid",
      spaceId: "space",
      jobToken: "token",
      provider,
      bash,
      modelCaller: async (options) => {
        const response = responses.shift();
        if (!response) throw new Error("No mock model response remaining");
        if (response.message.content) {
          await options.onText?.(response.message.content);
        }
        return response;
      },
      onEvent: (event) => {
        if (event.type === "tool_result") toolResults.push(event);
      },
    });

    expect(shellCommands).toEqual([]);
    expect(toolResults[0]?.isError).toBe(true);
    expect(toolResults[0]?.content).toContain('Unknown tool "js-exec"');
  });

  it("preserves the beginning and tail of truncated tool results", async () => {
    const bash = createAgentShell(
      {
        current: {
          apiUrl: "http://unused.invalid",
          spaceId: "space",
          jobToken: "token",
        },
      },
      platform.fetch,
    );
    const filePath = bash.fs.resolvePath(bash.getCwd(), "large.txt");
    await bash.fs.writeFile(filePath, `BEGIN\n${"x".repeat(8_000)}\nEND`, "utf8");
    const responses: Array<{ message: ChatMessage; finishReason: string }> = [
      {
        message: {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "read-large",
              type: "function",
              function: {
                name: "bash",
                arguments: JSON.stringify({ command: "cat large.txt" }),
              },
            },
          ],
        },
        finishReason: "tool_calls",
      },
      {
        message: { role: "assistant", content: "Done." },
        finishReason: "stop",
      },
    ];
    let callCount = 0;

    await runAgentPrompt({
      fetch: platform.fetch,
      pdf: platform.pdf,
      messages: [{ role: "user", content: "Read the large file" }],
      apiUrl: "http://unused.invalid",
      spaceId: "space",
      jobToken: "token",
      provider,
      bash,
      modelCaller: async (options) => {
        if (callCount === 1) {
          const modelContent = options.messages.at(-1)?.content ?? "";
          expect(modelContent.startsWith("BEGIN\n")).toBe(true);
          expect(modelContent).toContain("middle characters not shown");
          expect(modelContent.endsWith("\nEND")).toBe(true);
        }
        callCount += 1;
        const response = responses.shift();
        if (!response) throw new Error("No mock model response remaining");
        if (response.message.content) {
          await options.onText?.(response.message.content);
        }
        return response;
      },
    });
  });

  it("does not register the removed ai shell command", async () => {
    const bash = createAgentShell(
      {
        current: {
          apiUrl: "http://unused.invalid",
          spaceId: "space",
          jobToken: "token",
        },
      },
      platform.fetch,
    );

    expect((await bash.exec("ai hello")).exitCode).toBe(127);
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
    const bash = createAgentShell(
      {
        current: {
          apiUrl: "http://vektor.test",
          spaceId: "space",
          jobToken: "token",
        },
      },
      platform.fetch,
    );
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
    expect(requested.searchParams.get("documentId")).toBe("document-1");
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
    const bash = createAgentShell(
      {
        current: {
          apiUrl: "http://vektor.test",
          spaceId: "space",
          jobToken: "token",
        },
      },
      platform.fetch,
    );
    const responses: Array<{ message: ChatMessage; finishReason: string }> = [
      {
        message: {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "read-file-1",
              type: "function",
              function: {
                name: "read_file",
                arguments: JSON.stringify({ path: "44/44c9cc9f8c3f.md" }),
              },
            },
          ],
        },
        finishReason: "tool_calls",
      },
      {
        message: { role: "assistant", content: "Done." },
        finishReason: "stop",
      },
    ];
    const toolResults: Array<{ content: string; isError: boolean }> = [];

    await runAgentPrompt({
      fetch: platform.fetch,
      pdf: platform.pdf,
      messages: [{ role: "user", content: "Review the uploaded resume" }],
      apiUrl: "http://vektor.test",
      spaceId: "space",
      jobToken: "token",
      provider,
      bash,
      modelCaller: async (options) => {
        const response = responses.shift();
        if (!response) throw new Error("No mock model response remaining");
        if (response.message.content) {
          await options.onText?.(response.message.content);
        }
        return response;
      },
      onEvent: (event) => {
        if (event.type === "tool_result") toolResults.push(event);
      },
    });

    expect(toolResults[0]?.isError).toBe(false);
    const result = JSON.parse(toolResults[0]?.content ?? "{}") as {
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
    const bash = createAgentShell(
      {
        current: {
          apiUrl: "http://vektor.test",
          spaceId: "space",
          jobToken: "token",
        },
      },
      platform.fetch,
    );
    const responses: Array<{ message: ChatMessage; finishReason: string }> = [
      {
        message: {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "read-pdf-1",
              type: "function",
              function: {
                name: "read_file",
                arguments: JSON.stringify({ path: "44/abcd1234ef56.pdf" }),
              },
            },
          ],
        },
        finishReason: "tool_calls",
      },
      {
        message: { role: "assistant", content: "Done." },
        finishReason: "stop",
      },
    ];
    const toolResults: Array<{ content: string; isError: boolean }> = [];
    let calls = 0;

    await runAgentPrompt({
      fetch: platform.fetch,
      pdf: platform.pdf,
      messages: [{ role: "user", content: "Review the CV" }],
      apiUrl: "http://vektor.test",
      spaceId: "space",
      jobToken: "token",
      provider,
      bash,
      modelCaller: async (options) => {
        if (calls === 1) {
          const imageMessage = options.messages.find((message) => message.images?.length);
          expect(imageMessage?.images?.[0]?.mediaType).toBe("image/png");
          // The attachment key must point at the uploaded PNG render, not at
          // the PDF — chat history re-hydrates images from that key.
          expect(imageMessage?.imageAttachments?.[0]?.key).toBe("aa/aabbccdd.png");
        }
        calls += 1;
        const response = responses.shift();
        if (!response) throw new Error("No mock model response remaining");
        if (response.message.content) {
          await options.onText?.(response.message.content);
        }
        return response;
      },
      onEvent: (event) => {
        if (event.type === "tool_result") toolResults.push(event);
      },
    });

    expect(toolResults[0]?.isError).toBe(false);
    expect(toolResults[0]?.content).toContain("Page 1 of 1 of 44/abcd1234ef56.pdf");
    expect(toolResults[0]?.content).toContain('"needsOcr":false');
    expect(toolResults[0]?.content).toContain("uploads/44/abcd1234ef56.pdf.md");
    // The text layer must not be pre-chewed into the tool result — the image is
    // the primary artifact and the full markdown lives in the workspace.
    expect(toolResults[0]?.content).not.toContain("Resume of Max");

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
    const { hydrateMessageImages } = await import("#agent/chatTurns.ts");
    const pdfBytes = Buffer.from(minimalPdf(["BT /F1 12 Tf 72 700 Td (x) Tj ET"]));
    const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const platform = {
      blobStore: {
        read: async (_spaceId: string, key: string) =>
          key.endsWith(".pdf") ? pdfBytes : pngSignature,
      },
    } as unknown as import("#platform/platform.ts").Platform;

    const hydrated = await hydrateMessageImages(platform, "space", [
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
    const bash = createAgentShell(
      {
        current: {
          apiUrl: "http://vektor.test",
          spaceId: "space",
          jobToken: "token",
        },
      },
      platform.fetch,
    );

    try {
      expect((await bash.exec("vektor extension init test-extension")).exitCode).toBe(0);
      expect(
        (
          await bash.exec(
            "cd test-extension && zip ../test-extension.zip manifest.json dist",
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
