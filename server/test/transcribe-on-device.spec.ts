import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { onDeviceModel, primaryLanguage } from "#transcribe/on-device-assets.ts";

const KEYS = [
  "VEKTOR_TRANSCRIBE_TSTT_WASM",
  "VEKTOR_TRANSCRIBE_TSTT_MODEL",
  "VEKTOR_TRANSCRIBE_TSTT_LANGUAGE",
] as const;

const saved = new Map<string, string | undefined>(
  KEYS.map((key) => [key, process.env[key]]),
);
const dirs: string[] = [];

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "vektor-on-device-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const key of KEYS) {
    const value = saved.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("primaryLanguage", () => {
  it("reduces a tag to its primary subtag", () => {
    expect(primaryLanguage("de-DE")).toBe("de");
    expect(primaryLanguage("EN_us")).toBe("en");
    expect(primaryLanguage(" de ")).toBe("de");
  });

  it("is null for unset values", () => {
    expect(primaryLanguage(undefined)).toBeNull();
    expect(primaryLanguage("  ")).toBeNull();
  });
});

describe("onDeviceModel", () => {
  it("is unavailable until both files are configured", () => {
    delete process.env.VEKTOR_TRANSCRIBE_TSTT_WASM;
    delete process.env.VEKTOR_TRANSCRIBE_TSTT_MODEL;
    expect(onDeviceModel()).toBeNull();

    const dir = scratch();
    const wasm = join(dir, "tstt-lib-simd128.wasm");
    writeFileSync(wasm, "wasm");
    process.env.VEKTOR_TRANSCRIBE_TSTT_WASM = wasm;
    expect(onDeviceModel()).toBeNull();
  });

  it("describes the configured model and busts the cache when it changes", () => {
    const dir = scratch();
    const wasm = join(dir, "tstt-lib-simd128.wasm");
    const model = join(dir, "de.q8.tstt");
    writeFileSync(wasm, "wasm");
    writeFileSync(model, Buffer.alloc(2048));

    process.env.VEKTOR_TRANSCRIBE_TSTT_WASM = wasm;
    process.env.VEKTOR_TRANSCRIBE_TSTT_MODEL = model;
    process.env.VEKTOR_TRANSCRIBE_TSTT_LANGUAGE = "de-DE";

    const first = onDeviceModel();
    expect(first).toMatchObject({
      wasmPath: wasm,
      modelPath: model,
      model: "de.q8.tstt",
      language: "de",
      modelBytes: 2048,
    });

    utimesSync(model, new Date(), new Date(Date.now() + 5_000));
    const second = onDeviceModel();
    expect(second?.version).not.toBe(first?.version);
  });

  it("ignores paths that are not files", () => {
    const dir = scratch();
    process.env.VEKTOR_TRANSCRIBE_TSTT_WASM = dir;
    process.env.VEKTOR_TRANSCRIBE_TSTT_MODEL = join(dir, "missing.tstt");
    expect(onDeviceModel()).toBeNull();
  });
});
