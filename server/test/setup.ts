import "#canvasPlatformNode";
import { mkdirSync } from "node:fs";
import path from "node:path";

const { VEKTOR_TEST_DATA_ROOT, VITEST_POOL_ID } = process.env;
if (!VEKTOR_TEST_DATA_ROOT || !VITEST_POOL_ID) {
  throw new Error("The server specs run through vitest, with a data folder per worker");
}

// Workers run at the same time, and a server picks up whatever work it finds in its folder.
process.env.VEKTOR_DATA_DIR = path.join(VEKTOR_TEST_DATA_ROOT, VITEST_POOL_ID);
mkdirSync(process.env.VEKTOR_DATA_DIR, { recursive: true });
