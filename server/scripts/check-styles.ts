/**
 * Reports palette steps, hex literals and hard-coded shadows in app code.
 *
 * The design tokens in `src/styles/tokens.css` are the only place allowed to
 * spell a concrete colour. Anything here is a migration gap.
 *
 *   bun scripts/check-styles.ts            warn only
 *   bun scripts/check-styles.ts --strict   exit 1 on findings (CI)
 */
const ROOT = new URL("../", import.meta.url).pathname;
const SCAN = ["src/components", "src/web", "src/editor", "src/canvas/ui"];
const IGNORE_MARKER = "design-system-ignore";

const COLOR =
  String.raw`\b(?:bg|text|border|ring|divide|outline|placeholder|fill|stroke|from|via|to|decoration|accent|caret)-(?:neutral|gray|primary|red|green|blue|yellow|amber|orange|purple|pink|indigo|sky|teal|emerald|rose|slate|zinc|stone)-(?:10|15|25|50|100|200|300|400|500|600|700|800|900|950)\b(?:/\d+)?`;
const HEX = String.raw`#[0-9a-fA-F]{6}\b`;
const SHADOW = String.raw`\bshadow-(?:2xs|xs|sm|md|lg|xl|2xl)\b`;
const PATTERN = new RegExp(`(${COLOR})|(${HEX})|(${SHADOW})`, "g");

interface Finding {
  file: string;
  line: number;
  text: string;
  match: string;
}

const findings: Finding[] = [];
let scanned = 0;

for (const dir of SCAN) {
  const glob = new Bun.Glob(`${dir}/**/*.{ts,tsx,css}`);
  for await (const file of glob.scan({ cwd: ROOT })) {
    if (file.includes(".test.") || file.includes("check-styles")) continue;
    const source = await Bun.file(`${ROOT}${file}`).text();
    scanned++;
    source.split("\n").forEach((text, index) => {
      if (text.includes(IGNORE_MARKER)) return;
      for (const match of text.matchAll(PATTERN)) {
        findings.push({ file, line: index + 1, text: text.trim(), match: match[0] });
      }
    });
  }
}

const byFile = new Map<string, number>();
for (const finding of findings) {
  byFile.set(finding.file, (byFile.get(finding.file) ?? 0) + 1);
}

const worst = [...byFile].sort((a, b) => b[1] - a[1]).slice(0, 25);

console.log(`Scanned ${scanned} files, found ${findings.length} off-system styles.`);
for (const [file, count] of worst) console.log(`  ${String(count).padStart(4)}  ${file}`);

for (const finding of findings.slice(0, 40)) {
  console.log(`${finding.file}:${finding.line}: ${finding.match}`);
}

if (process.argv.includes("--strict") && findings.length > 0) {
  process.exit(1);
}
