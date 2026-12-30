import { describe, expect, test } from "vitest";
import { fetchApiByUrl } from "#agent/toolkit/api.ts";
import type { ToolConfig } from "#agent/toolkit/config.ts";
import { createSandbox, handleMcpRequest } from "#cli/mcp.ts";
import { nativePdfReader } from "#services/bun/pdf.ts";
import { services } from "./helpers/services.ts";

const config: ToolConfig = {
  fetch: services.fetch,
  pdf: nativePdfReader,
  fetchApi: fetchApiByUrl,
  apiUrl: "https://vektor.example.test",
  spaceId: "space-test",
};

const requestMeta = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientCapabilities": {},
};

describe("MCP stdio server", () => {
  test("advertises the modern stateless protocol through server/discover", async () => {
    const response = await handleMcpRequest(config, {
      jsonrpc: "2.0",
      id: "discover-1",
      method: "server/discover",
      params: { _meta: requestMeta },
    });

    expect(response).toMatchObject({
      jsonrpc: "2.0",
      id: "discover-1",
      result: {
        resultType: "complete",
        supportedVersions: ["2026-07-28"],
        capabilities: { tools: {} },
        ttlMs: 3_600_000,
        cacheScope: "public",
        _meta: {
          "io.modelcontextprotocol/serverInfo": {
            name: "vektor-mcp",
            version: "1.0.0",
          },
        },
      },
    });
  });

  test("requires protocol version and client capabilities on every request", async () => {
    const response = await handleMcpRequest(config, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: { _meta: {} },
    });

    expect(response).toMatchObject({
      id: 1,
      error: { code: -32602 },
    });
  });

  test("returns the MCP unsupported-version error with supported versions", async () => {
    const response = await handleMcpRequest(config, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
      params: {
        _meta: {
          ...requestMeta,
          "io.modelcontextprotocol/protocolVersion": "2025-11-25",
        },
      },
    });

    expect(response).toEqual({
      jsonrpc: "2.0",
      id: 2,
      error: {
        code: -32022,
        message: "Unsupported protocol version",
        data: {
          supported: ["2026-07-28"],
          requested: "2025-11-25",
        },
      },
    });
  });

  test("marks cacheable tool lists and all successful results as complete", async () => {
    const response = await handleMcpRequest(config, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/list",
      params: { _meta: requestMeta },
    });

    expect(response?.result).toMatchObject({
      resultType: "complete",
      ttlMs: 300_000,
      cacheScope: "private",
      _meta: {
        "io.modelcontextprotocol/serverInfo": {
          name: "vektor-mcp",
          version: "1.0.0",
        },
      },
    });
  });

  test("uses the modern tools/call parameter shape", async () => {
    const response = await handleMcpRequest(config, {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        _meta: requestMeta,
        name: "search_documents",
        arguments: "{}",
      },
    });

    expect(response).toMatchObject({
      id: 4,
      error: { code: -32602 },
    });
  });

  test("rejects parameters that are outside the current RPC schemas", async () => {
    const response = await handleMcpRequest(config, {
      jsonrpc: "2.0",
      id: 5,
      method: "server/discover",
      params: { _meta: requestMeta, legacy: true },
    });

    expect(response).toMatchObject({
      id: 5,
      error: { code: -32602 },
    });
  });

  test("reports unknown tools as protocol errors", async () => {
    const response = await handleMcpRequest(config, {
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: {
        _meta: requestMeta,
        name: "missing_tool",
      },
    });

    expect(response).toMatchObject({
      id: 6,
      error: {
        code: -32602,
        message: "Unknown tool: missing_tool",
      },
    });
  });

  test("offers the sandboxed bash and javascript tools to MCP clients", async () => {
    const sandbox = createSandbox({ current: config }, services.fetch);
    const response = await handleMcpRequest(
      config,
      {
        jsonrpc: "2.0",
        id: 7,
        method: "tools/list",
        params: { _meta: requestMeta },
      },
      sandbox,
    );

    const names = (
      (response as { result?: { tools?: Array<{ name: string }> } }).result?.tools ?? []
    ).map((tool) => tool.name);
    expect(names).toContain("bash");
    expect(names).toContain("javascript");
  });

  test("refuses bash when no sandbox is configured", async () => {
    const response = await handleMcpRequest(config, {
      jsonrpc: "2.0",
      id: 8,
      method: "tools/call",
      params: { _meta: requestMeta, name: "bash", arguments: { command: "echo hi" } },
    });

    expect(response).toMatchObject({
      id: 8,
      error: { code: -32602, message: "Unknown tool: bash" },
    });
  });

  test("runs commands and keeps the sandbox between calls", async () => {
    const sandbox = createSandbox({ current: config }, services.fetch);
    const call = (id: number, command: string) =>
      handleMcpRequest(
        config,
        {
          jsonrpc: "2.0",
          id,
          method: "tools/call",
          params: { _meta: requestMeta, name: "bash", arguments: { command } },
        },
        sandbox,
      );

    const echoed = await call(9, "echo hello from the sandbox");
    expect(echoed).toMatchObject({
      id: 9,
      result: { content: [{ type: "text", text: "hello from the sandbox" }] },
    });

    const usage = await call(10, "vektor --help");
    expect(usage).toMatchObject({
      id: 10,
      result: {
        content: [{ type: "text", text: expect.stringContaining("usage: vektor") }],
      },
    });

    await call(11, "echo kept > note.txt");
    const kept = await call(12, "cat note.txt");
    expect(kept).toMatchObject({
      id: 12,
      result: { content: [{ type: "text", text: "kept" }] },
    });
  });
});
