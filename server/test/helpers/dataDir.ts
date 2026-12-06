import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

export default function setup() {
  if (process.env.VEKTOR_DATA_DIR) return;

  const directory = mkdtempSync(path.join(tmpdir(), "vektor-test-"));
  process.env.VEKTOR_DATA_DIR = directory;

  return () => {
    rmSync(directory, { recursive: true, force: true });
  };
}
