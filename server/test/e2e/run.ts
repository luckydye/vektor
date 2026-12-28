import { startTestServer, testBaseUrl, waitForServer } from "#test/helpers/server.ts";
import { generateClientAssetsModule } from "../../scripts/client-assets.ts";
import { generateClientManifestModule } from "../../scripts/client-manifest.ts";
import { startFakeModel } from "./model.ts";
import { seed } from "./seed.ts";

async function buildClient(): Promise<void> {
  const appDir = new URL("../..", import.meta.url).pathname;
  const build = Bun.spawn(["bun", "./scripts/build-web.ts"], {
    cwd: appDir,
    stdout: "ignore",
    stderr: "inherit",
  });
  if ((await build.exited) !== 0) throw new Error("web build failed");
  await Promise.all([generateClientAssetsModule(), generateClientManifestModule()]);
}

const PORT = Number(process.env.VEKTOR_E2E_PORT ?? 4398);
const baseUrl = testBaseUrl(PORT);

if (process.env.VEKTOR_E2E_SKIP_BUILD !== "1") await buildClient();

const model = startFakeModel();
const server = startTestServer(PORT, {
  VEKTOR_NO_AUTH: "1",
  VEKTOR_SITE_URL: baseUrl,
  VEKTOR_API_URL: baseUrl,
  AUTH_SECRET: "e2e-test-secret",
  VEKTOR_AI_PROVIDER: "ollama",
  VEKTOR_AI_MODEL: "fake",
  VEKTOR_AI_BASE_URL: model.url,
  VEKTOR_JOB_FETCH_ALLOW_PRIVATE: "1",
});

const stop = () => {
  model.stop();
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
const seeded = await seed(baseUrl);

const playwright = Bun.spawn(
  [
    "bunx",
    "playwright",
    "test",
    "--config",
    "playwright.config.ts",
    ...Bun.argv.slice(2),
  ],
  {
    env: {
      ...process.env,
      VEKTOR_E2E_BASE_URL: baseUrl,
      VEKTOR_E2E_SPACE: seeded.slug,
      VEKTOR_E2E_DOCUMENT: seeded.documentSlugs[0] ?? "untitled",
      VEKTOR_E2E_CANVAS: seeded.canvasId,
      VEKTOR_E2E_CANVAS_SECOND: seeded.secondCanvasSlug,
      VEKTOR_E2E_CANVAS_PLATFORM: seeded.platformCanvasId,
    },
    stdout: "inherit",
    stderr: "inherit",
    cwd: new URL("../..", import.meta.url).pathname,
  },
);

const code = await playwright.exited;
stop();
process.exit(code);
