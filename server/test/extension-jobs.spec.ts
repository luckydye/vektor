import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fetchApiByUrl } from "#agent/toolkit/api.ts";
import { callTool, listTools } from "#agent/tools/index.ts";
import { createZipBuffer } from "#utils/zip.ts";
import {
  createApiRequest,
  startTestServer,
  type TestServerProcess,
  testBaseUrl,
  waitForServer,
} from "./helpers/server.ts";

const PORT = 7595;
const BASE_URL = testBaseUrl(PORT);
const apiRequest = createApiRequest(BASE_URL);

let serverProcess: TestServerProcess;
let spaceId: string;

function extensionZip(id: string, jobId: string, outputPrefix: string): Uint8Array {
  return createZipBuffer([
    {
      name: "manifest.json",
      data: Buffer.from(
        JSON.stringify({
          id,
          name: `${id} Test`,
          version: "1.0.0",
          entries: {},
          jobs: [{ id: jobId, name: "Shared Job", entry: "jobs/run.js" }],
        }),
      ),
    },
    {
      name: "jobs/run.js",
      data: Buffer.from(`
        const value = input.value || "none";
        log("ran ${outputPrefix}");
        await output({
          text: { type: "text", value: "${outputPrefix}:" + value },
          file: { type: "file", url: "/uploads/${outputPrefix}.txt" },
          raw: "${outputPrefix}",
        });
      `),
    },
  ]);
}

async function uploadExtension(id: string, jobId: string, outputPrefix: string) {
  const bytes = extensionZip(id, jobId, outputPrefix);
  const form = new FormData();
  form.append("file", new File([bytes], `${id}.zip`, { type: "application/zip" }));
  const response = await fetch(`${BASE_URL}/api/v1/spaces/${spaceId}/extensions`, {
    method: "POST",
    body: form,
  });
  if (!response.ok) {
    throw new Error(
      `extension upload failed ${response.status}: ${await response.text()}`,
    );
  }
}

async function apiJson<T>(path: string, options: RequestInit = {}): Promise<T> {
  const response = await apiRequest(path, options);
  if (!response.ok) {
    throw new Error(
      `${options.method ?? "GET"} ${path} → ${response.status}: ${await response.text()}`,
    );
  }
  return (await response.json()) as T;
}

beforeAll(async () => {
  serverProcess = startTestServer(PORT, {
    VEKTOR_NO_AUTH: "1",
    VEKTOR_IN_MEMORY_DB: "1",
    VEKTOR_API_ONLY: "1",
    AUTH_SECRET: "extension-jobs-test-secret",
  });
  await waitForServer(BASE_URL);

  const space = await apiJson<{ space: { id: string } }>("/api/v1/spaces", {
    method: "POST",
    body: JSON.stringify({ name: "Extension Jobs Tests", slug: "extension-jobs" }),
  });
  spaceId = space.space.id;

  await uploadExtension("alpha-ext", "alpha-job", "alpha");
  await uploadExtension("beta-ext", "beta-job", "beta");
}, 60_000);

afterAll(() => {
  serverProcess?.kill();
});

type JobRunResponse = {
  outputs: { text?: { value?: string }; raw?: string };
  logs: string[];
};

describe("POST /api/v1/spaces/:spaceId/jobs/run extensionId", () => {
  it("runs the job from the requested extension", async () => {
    const result = await apiJson<JobRunResponse>(`/api/v1/spaces/${spaceId}/jobs/run`, {
      method: "POST",
      body: JSON.stringify({
        extensionId: "beta-ext",
        jobId: "beta-job",
        inputs: { value: "x" },
      }),
    });

    expect(result.outputs.text?.value).toBe("beta:x");
    expect(result.outputs.raw).toBe("beta");
    expect(result.logs).toContain("ran beta");
  });

  it("keeps existing resolution when extensionId is omitted", async () => {
    const result = await apiJson<JobRunResponse>(`/api/v1/spaces/${spaceId}/jobs/run`, {
      method: "POST",
      body: JSON.stringify({ jobId: "alpha-job", inputs: { value: "x" } }),
    });

    expect(result.outputs.text?.value).toBe("alpha:x");
  });

  it("rejects a job that the requested extension does not define", async () => {
    const response = await apiRequest(`/api/v1/spaces/${spaceId}/jobs/run`, {
      method: "POST",
      body: JSON.stringify({ extensionId: "beta-ext", jobId: "alpha-job" }),
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: 'Job "alpha-job" not found in extension "beta-ext"',
    });
  });

  it("rejects an extension that does not exist", async () => {
    const response = await apiRequest(`/api/v1/spaces/${spaceId}/jobs/run`, {
      method: "POST",
      body: JSON.stringify({ extensionId: "missing-ext", jobId: "alpha-job" }),
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: 'Job "alpha-job" not found in extension "missing-ext"',
    });
  });
});

describe("run_extension_job agent tool", () => {
  it("is advertised with the direct extension job contract", async () => {
    const tools = listTools({
      fetchApi: fetchApiByUrl,
      apiUrl: "http://vektor.test",
      spaceId: "space",
      jobToken: "token",
    });
    const tool = tools.find((candidate) => candidate.name === "run_extension_job");

    expect(tool).toBeDefined();
    expect(tool?.description).toContain(
      "Run one extension job directly and wait for its output; use list_extensions to find job ids",
    );
    expect(tool?.description).toMatch(/Long-running jobs block the turn/);
    expect(tool?.inputSchema.required).toEqual(["extensionId", "jobId"]);
    expect(Object.keys(tool?.inputSchema.properties ?? {})).toEqual([
      "extensionId",
      "jobId",
      "inputs",
      "node",
    ]);
  });

  it("runs the job synchronously and unwraps typed outputs", async () => {
    const originalFetch = globalThis.fetch;
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    globalThis.fetch = async (input, init) => {
      requests.push({ url: String(input), init });
      return Response.json({
        outputs: {
          text: { type: "text", value: "beta:x" },
          file: { type: "file", url: "/uploads/beta.txt" },
          blob: { type: "blob", url: "/api/v1/spaces/space/jobs/blobs/abc" },
          raw: 42,
        },
        logs: ["ran beta"],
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
        "run_extension_job",
        {
          extensionId: "beta-ext",
          jobId: "beta-job",
          inputs: { value: "x" },
          node: "runner-1",
        },
      );
    } finally {
      globalThis.fetch = originalFetch;
    }

    expect(result).toEqual({
      outputs: {
        text: "beta:x",
        file: "/uploads/beta.txt",
        blob: "/api/v1/spaces/space/jobs/blobs/abc",
        raw: 42,
      },
      logs: ["ran beta"],
    });
    expect(requests).toHaveLength(1);
    const requested = new URL(requests[0]?.url ?? "");
    expect(requested.pathname).toBe("/api/v1/spaces/space/jobs/run");
    expect(requests[0]?.init?.method).toBe("POST");
    expect(JSON.parse(String(requests[0]?.init?.body))).toEqual({
      extensionId: "beta-ext",
      jobId: "beta-job",
      inputs: { value: "x" },
      node: "runner-1",
    });
    expect(new Headers(requests[0]?.init?.headers).get("X-Job-Token")).toBe("token");
  });
});
