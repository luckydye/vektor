import { defineConfig, devices } from "@playwright/test";

const baseURL = process.env.VEKTOR_E2E_BASE_URL ?? "http://127.0.0.1:4398";

export default defineConfig({
  testDir: "./test/e2e",
  testMatch: /.*\.e2e\.ts/,
  outputDir: "./test/e2e/.results",

  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: process.env.CI ? "line" : "list",
  timeout: 60_000,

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
