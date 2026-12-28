import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

export function setup() {
  const directory = mkdtempSync(path.join(tmpdir(), "vektor-test-"));
  process.env.VEKTOR_TEST_DATA_ROOT = directory;

  return () => {
    rmSync(directory, { recursive: true, force: true });
  };
}
