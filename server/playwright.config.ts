import { defineConfig, devices } from "@playwright/test";

const baseURL = process.env.VEKTOR_E2E_BASE_URL ?? "http://127.0.0.1:4398";

export default defineConfig({
  testDir: "./test/e2e",
  testMatch: /.*\.e2e\.ts/,
  outputDir: "./test/e2e/.results",

  fullyParallel: true,
  workers: 4,
  retries: 0,
  reporter: process.env.CI ? "line" : "list",
  timeout: 30_000,
  expect: { timeout: 10_000 },
  maxFailures: 5,

  use: {
    baseURL,
    // The onboarding tour opens over the page on a first visit.
    storageState: {
      cookies: [],
      origins: [
        {
          origin: baseURL,
          localStorage: [{ name: "onboarding-document-organization", value: "true" }],
        },
      ],
    },
    // Headless Chromium draws WebGL on the CPU unless told otherwise, several times slower.
    launchOptions: {
      args: process.platform === "darwin" ? ["--use-angle=metal", "--enable-gpu"] : [],
    },
    colorScheme: "light",
    locale: "en-US",
    timezoneId: "UTC",
    trace: "retain-on-failure",
    contextOptions: { reducedMotion: "reduce" },
  },

  projects: [
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } },
    },
  ],
});
