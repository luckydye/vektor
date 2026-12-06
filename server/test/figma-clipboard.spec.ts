import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { figmaClipboardToFrames, figmaClipboardToSVG } from "#utils/figma.ts";

const html = readFileSync(
  join(import.meta.dirname, "fixtures/figma-clipboard.html"),
  "utf8",
);
const svgHtml = readFileSync(
  join(import.meta.dirname, "fixtures/figma-clipboard-svg.html"),
  "utf8",
);
const complexHtml = readFileSync(
  join(import.meta.dirname, "fixtures/figma-clipboard-complex.html"),
  "utf8",
);

describe("figmaClipboardToSVG", () => {
  it("returns null for non-figma html", async () => {
    expect(await figmaClipboardToSVG("<div>hello</div>")).toBeNull();
  });

  it("renders the selected frame as an SVG of the root size", async () => {
    const svg = await figmaClipboardToSVG(html);
    expect(svg).not.toBeNull();
    expect(svg).toContain('viewBox="0 0 512 512"');
    expect(svg).toContain('width="512" height="512"');
  });

  it("decodes VECTOR nodes into real path geometry, not rects", async () => {
    const svg = (await figmaClipboardToSVG(html))!;
    const paths = svg.match(/<path /g) ?? [];
    expect(paths.length).toBe(3);
    expect(svg).toContain('fill="#ffffff"');
    expect(svg).toContain('stroke="#ffffff"');
    expect((svg.match(/<rect /g) ?? []).length).toBe(1);
  });

  it("produces the expected vertex coordinates (vector-network decode)", async () => {
    const svg = (await figmaClipboardToSVG(html))!;
    expect(svg).toContain("178.761 13.588");
    expect(svg).toContain("36.256 2.937");
    expect(svg).toContain("2.113 8.063");
  });
});

describe("figmaClipboardToFrames (HTML-entity-encoded clipboard)", () => {
  it("decodes when comment markers are HTML-entity-encoded in attribute values", async () => {
    const frames = await figmaClipboardToFrames(complexHtml);
    expect(frames).not.toBeNull();
    expect(frames?.length).toBe(1);
    expect(frames?.[0].name).toBe("iPhone 16 Pro - 1");
    expect(frames?.[0].width).toBe(402);
    expect(frames?.[0].height).toBe(874);
  });

  it("renders INSTANCE nodes via their master SYMBOL children", async () => {
    const frames = (await figmaClipboardToFrames(complexHtml))!;
    const svg = frames[0].svg;
    expect((svg.match(/<rect /g) ?? []).length).toBeGreaterThan(0);
    expect((svg.match(/<path /g) ?? []).length).toBeGreaterThan(0);
    expect((svg.match(/<text /g) ?? []).length).toBeGreaterThan(0);
  });
});

describe("figmaClipboardToFrames", () => {
  it("returns one frame per selected top-level node", async () => {
    const frames = (await figmaClipboardToFrames(html))!;
    expect(frames).not.toBeNull();
    expect(frames.length).toBe(1);
    expect(frames[0].name).toBe("Group 13");
    expect(frames[0].width).toBe(512);
    expect(frames[0].height).toBe(512);
    expect(frames[0].svg).toContain('viewBox="0 0 512 512"');
    expect(frames[0].svg).toContain("<path ");
  });

  it("scales vector vertices from normalizedSize to the node's render size", async () => {
    const frames = (await figmaClipboardToFrames(svgHtml))!;
    expect(frames.length).toBe(1);
    const svg = frames[0].svg;
    expect(svg).toContain('viewBox="0 0 64 64"');
    expect(svg).toContain('cx="32" cy="32" rx="32" ry="32"');
    expect(svg).toContain('fill="#26522e"');
    expect(svg).toContain('fill="#6eb57f"');
    expect(svg).toContain("L26.667 4.541");
    expect(svg).toContain('fill="#1c3f23"');
  });
});
