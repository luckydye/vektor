import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readWorkflowRunLogLines } from "#utils/workflowRunLogs.ts";
import {
  createApiRequest,
  testBaseUrl,
  testServerCommand,
  waitForServer,
} from "./helpers/server.ts";

const PORT = 7476;
const BASE_URL = testBaseUrl(PORT);
const apiRequest = createApiRequest(BASE_URL);

const EXTENSION_ZIP = join(
  import.meta.dirname,
  "../../extensions/extensions/workflow-builder/workflow-builder.zip",
);

const WORKFLOW_SCRIPT = `\
// Download pages listed in the sitemap at the given URL
const sitemapResult = await runJob('workflow-builder', 'sitemap-download', { 
  urlKey: 'URL', 
  limit: '2', 
  file: "https://greentrails.de/de/"
});

// Convert each downloaded HTML page to markdown
const mdFiles = await runJob('workflow-builder', 'for-each-file', {
  subJobId: 'convert',
  inputKey: 'content',
  selector: 'body',
  inputFormat: 'html',
  outputFormat: 'markdown',
  file: sitemapResult.file,
});

return { 
  result: mdFiles.result 
};
`;


let serverProcess: ReturnType<typeof Bun.spawn>;
let serverLogs = "";
let spaceId: string;
let workflowDocId: string;
let completedRunId: string | null = null;
let completedRunResult: unknown;


async function apiJson<T>(path: string, options: RequestInit = {}): Promise<T> {
  const res = await apiRequest(path, options);
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`${options.method ?? "GET"} ${path} → ${res.status}: ${body}`);
  }
  return res.json() as Promise<T>;
}

type RunState = {
  runId: string;
  createdAt: string;
  status: string;
  error: string | null;
  logs: string[];
  resultArtifact: { key: string; url: string } | null;
};

async function pollRunUntilDone(
  space: string,
  runId: string,
  { timeoutMs = 90_000, pollMs = 1_500 } = {},
): Promise<RunState> {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    let run: RunState;
    try {
      run = await apiJson<RunState>(`/api/v1/spaces/${space}/workflows/runs/${runId}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const isConnErr =
        msg.includes("ConnectionRefused") ||
        msg.includes("ECONNREFUSED") ||
        msg.includes("Unable to connect") ||
        (err as NodeJS.ErrnoException).code === "ECONNREFUSED";
      if (isConnErr) {
        const tail = serverLogs.split("\n").slice(-30).join("\n");
        throw new Error(
          `Server crashed while workflow was running.\n\n` +
            `Last server output:\n${tail || "(none)"}`,
        );
      }
      throw err;
    }

    if (run.status !== "pending" && run.status !== "running") {
      const logs = await readWorkflowRunLogLines(apiJson, space, run);
      return { ...run, logs };
    }
    await Bun.sleep(pollMs);
  }

  throw new Error(`Workflow run ${runId} did not finish within ${timeoutMs / 1000}s`);
}

function summariseFailure(run: RunState): string {
  const lines: string[] = [`status: ${run.status}`, `error: ${run.error ?? "(none)"}`];
  if (run.logs.length) lines.push(`logs: ${run.logs.slice(-5).join(" | ")}`);
  return lines.join("\n");
}

async function readRunResult(run: RunState): Promise<Record<string, unknown>> {
  if (!run.resultArtifact)
    throw new Error("Workflow completed without a result artifact");
  return await apiJson<Record<string, unknown>>(run.resultArtifact.url);
}


beforeAll(async () => {
  serverProcess = Bun.spawn(testServerCommand(PORT), {
    env: {
      ...process.env,
      VEKTOR_NO_AUTH: "1",
      VEKTOR_IN_MEMORY_DB: "1",
      VEKTOR_API_ONLY: "1",
      VEKTOR_JOB_FETCH_ALLOW_PRIVATE: "1",
      HOST: "127.0.0.1",
      NODE_ENV: "test",
      AUTH_SECRET: "test-secret-for-workflow-integration-testing",
    },
    stdout: "pipe",
    stderr: "pipe",
    cwd: `${import.meta.dirname}/..`,
  });
  (async () => {
    for await (const chunk of serverProcess.stdout) {
      serverLogs += new TextDecoder().decode(chunk);
    }
  })();
  (async () => {
    for await (const chunk of serverProcess.stderr) {
      serverLogs += new TextDecoder().decode(chunk);
    }
  })();

  await waitForServer(BASE_URL);

  const spaceRes = await apiJson<{ space: { id: string } }>("/api/v1/spaces", {
    method: "POST",
    body: JSON.stringify({
      name: "Workflow Test Space",
      slug: "workflow-test",
      preferences: { workflowCreationEnabled: "true" },
    }),
  });
  spaceId = spaceRes.space.id;

  const zipBytes = await Bun.file(EXTENSION_ZIP).arrayBuffer();
  const form = new FormData();
  form.append(
    "file",
    new File([zipBytes], "workflow-builder.zip", { type: "application/zip" }),
  );
  const extRes = await fetch(`${BASE_URL}/api/v1/spaces/${spaceId}/extensions`, {
    method: "POST",
    body: form,
  });
  if (!extRes.ok) {
    throw new Error(`Extension upload failed ${extRes.status}: ${await extRes.text()}`);
  }

  const docRes = await apiJson<{ document: { id: string } }>(
    `/api/v1/spaces/${spaceId}/documents`,
    {
      method: "POST",
      body: JSON.stringify({
        type: "workflow",
        content: WORKFLOW_SCRIPT,
        properties: { title: "Sitemap to Markdown" },
      }),
    },
  );
  workflowDocId = docRes.document.id;
}, 30_000);

afterAll(() => {
  serverProcess?.kill();
});


describe("workflow: sitemap download + HTML-to-markdown conversion", () => {
  it("workflow-builder extension is installed in the space", async () => {
    const { extensions } = await apiJson<{ extensions: { id: string }[] }>(
      `/api/v1/spaces/${spaceId}/extensions`,
    );
    const ids = extensions.map((e) => e.id);
    expect(ids).toContain("workflow-builder");
  });

  it("workflow document was created with the correct content", async () => {
    const { document } = await apiJson<{
      document: { id: string; type: string | null; content: string };
    }>(`/api/v1/spaces/${spaceId}/documents/${workflowDocId}`);

    expect(document.id).toBe(workflowDocId);
    expect(document.type).toBe("workflow");
    expect(document.content).toContain("sitemap-download");
    expect(document.content).toContain("for-each-file");
    expect(document.content).toContain("outputFormat: 'markdown'");
  });

  it("runs the workflow, completes successfully, and output contains no HTML tags", async () => {
    const { runId } = await apiJson<{ runId: string }>(
      `/api/v1/spaces/${spaceId}/workflows/runs`,
      {
        method: "POST",
        body: JSON.stringify({ documentId: workflowDocId }),
      },
    );
    expect(typeof runId).toBe("string");
    expect(runId.length).toBeGreaterThan(0);

    const run = await pollRunUntilDone(spaceId, runId);

    if (run.status !== "completed") {
      throw new Error(`Workflow ended unexpectedly:\n${summariseFailure(run)}`);
    }
    expect(run.status).toBe("completed");

    const result = (await readRunResult(run)).result;
    completedRunId = runId;
    completedRunResult = result;
    expect(result).toBeDefined();
    expect(typeof result).toBe("string");

    const resultStr = result as string;
    expect(resultStr.length).toBeGreaterThan(0);

    const HTML_TAG =
      /<\/?(?:html|head|body|div|span|p|a|h[1-6]|ul|ol|li|dl|dt|dd|table|thead|tbody|tfoot|tr|td|th|section|article|header|footer|nav|main|aside|figure|figcaption|iframe|form|input|button|select|option|textarea|label|script|style|link|meta|noscript|canvas|svg|video|audio|source|picture|img|br|hr|em|strong|i|b|u|s|del|ins|sub|sup|small|mark|abbr|cite|q|code|pre|blockquote|details|summary)[^>]*>/gi;

    expect(resultStr).not.toMatch(HTML_TAG);
  }, 90_000);

  it("resumes a prior run from its cached steps instead of re-executing them", async () => {
    if (!completedRunId) throw new Error("The run test must succeed before this one");

    const { runId } = await apiJson<{ runId: string }>(
      `/api/v1/spaces/${spaceId}/workflows/runs`,
      {
        method: "POST",
        body: JSON.stringify({ resumeFromRunId: completedRunId }),
      },
    );
    expect(runId).not.toBe(completedRunId);

    const run = await pollRunUntilDone(spaceId, runId);
    if (run.status !== "completed") {
      throw new Error(`Resumed run ended unexpectedly:\n${summariseFailure(run)}`);
    }

    const replayed = run.logs.filter((line) => line.includes("resume: replayed cached"));
    expect(replayed.length).toBe(2);
    expect((await readRunResult(run)).result).toEqual(completedRunResult);
  }, 60_000);

  it("rejects resuming a run that does not exist", async () => {
    const res = await apiRequest(`/api/v1/spaces/${spaceId}/workflows/runs`, {
      method: "POST",
      body: JSON.stringify({ resumeFromRunId: "doc_missing" }),
    });
    expect(res.status).toBe(404);
  });
});
