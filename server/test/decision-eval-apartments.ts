/**
 * Second domain for the bot decision model: choosing a flat.
 *
 *   cd server && bun test/decision-eval-apartments.ts
 *
 * Different shape from the job run: rent and commute are numeric with
 * direction "min", the budget is a max constraint, and one attribute is
 * boolean. Nothing in the engine knows about jobs.
 */
import { fetchApiByUrl } from "#agent/toolkit/api.ts";
import { callTool } from "#agent/tools/index.ts";

const config = {
  fetchApi: fetchApiByUrl,
  apiUrl: "https://vektor.example.test",
  spaceId: "space-test",
  jobToken: `header.${Buffer.from(JSON.stringify({ user_id: "bot:flats" })).toString("base64url")}.sig`,
};

const model = {
  criteria: [
    { key: "rent", weight: 30, direction: "min", normalize: { min: 700, max: 2200 } },
    { key: "commute", weight: 25, direction: "min", normalize: { min: 5, max: 60 } },
    { key: "size", weight: 20, normalize: { min: 35, max: 110 } },
    { key: "furnished", weight: 10, values: { false: 0, true: 1 } },
    { key: "transit", weight: 15, values: { far: 0, near: 0.5, doorstep: 1 } },
  ],
  constraints: [
    { key: "rent", max: 1800 },
    { key: "rooms", min: 2 },
    { key: "contract", in: ["unlimited"] },
    { key: "pets", in: ["yes"] },
  ],
};

const base = { rooms: 2, contract: "unlimited", pets: "yes" };

type Posting = {
  id: string;
  attributes: Record<string, unknown>;
  expected: { verdict: "reject"; reason?: string } | { verdict: "rank" };
};

const postings: Posting[] = [
  {
    id: "kreuzberg-cheap",
    attributes: {
      ...base,
      rent: 950,
      commute: 40,
      size: 55,
      furnished: true,
      transit: "doorstep",
    },
    expected: { verdict: "rank" },
  },
  {
    id: "prenzlauer",
    attributes: {
      ...base,
      rent: 1500,
      commute: 25,
      size: 78,
      furnished: false,
      transit: "near",
    },
    expected: { verdict: "rank" },
  },
  {
    id: "far-out-big",
    attributes: {
      ...base,
      rent: 1200,
      commute: 65,
      size: 100,
      furnished: false,
      transit: "far",
      rooms: 3,
    },
    expected: { verdict: "rank" },
  },
  {
    id: "rent-unknown",
    attributes: { ...base, commute: 30, size: 70, furnished: false, transit: "near" },
    expected: { verdict: "rank" },
  },
  {
    id: "rent-at-cap",
    attributes: {
      ...base,
      rent: 1800,
      commute: 20,
      size: 60,
      furnished: false,
      transit: "doorstep",
    },
    expected: { verdict: "rank" },
  },
  {
    id: "rent-over-cap",
    attributes: { ...base, rent: 1801, commute: 20, size: 60, furnished: false },
    expected: { verdict: "reject", reason: "rent is 1801, above 1800" },
  },
  {
    id: "no-pets",
    attributes: { ...base, rent: 1200, commute: 20, size: 60, pets: "no" },
    expected: { verdict: "reject", reason: 'pets is "no", not one of yes' },
  },
  {
    id: "fixed-term",
    attributes: { ...base, rent: 1200, commute: 20, size: 60, contract: "12 months" },
    expected: {
      verdict: "reject",
      reason: 'contract is "12 months", not one of unlimited',
    },
  },
  {
    id: "studio",
    attributes: { ...base, rent: 900, commute: 15, size: 38, rooms: 1 },
    expected: { verdict: "reject", reason: "rooms is 1, below 2" },
  },
];

const clean = postings.filter((posting) => posting.expected.verdict === "rank");

type Ranked = {
  id: string;
  score: number;
  coverage: number;
  assumed: string[];
  unverified: string[];
};
type Result = { ranked: Ranked[]; rejected: Array<{ id: string; reasons: string[] }> };

async function score(candidates: unknown, override: object = model): Promise<Result> {
  return (await callTool(config, "score_candidates", {
    model: override,
    candidates,
  })) as Result;
}

let checks = 0;
let failures = 0;

function check(label: string, ok: boolean, detail = ""): void {
  checks += 1;
  if (!ok) failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? `  (${detail})` : ""}`);
}

function table(rows: Array<Record<string, string | number>>): void {
  const columns = Object.keys(rows[0] ?? {});
  const widths = columns.map((column) =>
    Math.max(column.length, ...rows.map((row) => String(row[column] ?? "").length)),
  );
  const line = (values: Array<string | number>) =>
    values.map((value, index) => String(value).padEnd(widths[index])).join("  ");
  console.log(line(columns));
  console.log(line(widths.map((width) => "-".repeat(width))));
  for (const row of rows) console.log(line(columns.map((column) => row[column] ?? "")));
}

async function main(): Promise<void> {
  console.log("\n## Verdicts\n");
  for (const posting of postings) {
    const result = await score([posting]);
    const ranked = result.ranked[0];
    const rejection = result.rejected[0];
    const actual = ranked ? "rank" : "reject";
    const detail = ranked
      ? `score ${ranked.score} · coverage ${ranked.coverage}${
          ranked.unverified.length ? ` · unverified ${ranked.unverified.join(",")}` : ""
        }`
      : (rejection?.reasons.join("; ") ?? "");
    const ok =
      posting.expected.verdict === actual &&
      (posting.expected.verdict !== "reject" ||
        posting.expected.reason === undefined ||
        rejection?.reasons.includes(posting.expected.reason) === true);
    check(`${posting.id}: ${actual}`, ok, detail);
  }

  console.log("\n## Ranking\n");
  const field = await score(
    clean.map((posting) => ({ id: posting.id, attributes: posting.attributes })),
  );
  table(
    field.ranked.map((entry, index) => ({
      rank: index + 1,
      flat: entry.id,
      score: entry.score,
      coverage: entry.coverage,
      assumed: entry.assumed.join(", ") || "—",
      unverified: entry.unverified.join(", ") || "—",
    })),
  );
  check(
    "cheapest flat with a doorstep train wins",
    field.ranked[0]?.id === "kreuzberg-cheap",
  );
  check(
    "the 1800 cap is inclusive, the 1801 listing is out",
    field.ranked.some((entry) => entry.id === "rent-at-cap"),
  );
  check(
    "a flat with no rent stated still ranks, flagged",
    field.ranked
      .find((entry) => entry.id === "rent-unknown")
      ?.unverified.includes("rent") === true,
  );

  console.log("\n## Direction (lower is better)\n");
  const kreuzberg = clean[0];
  const cheaper = await score([
    { id: "same-flat-850", attributes: { ...kreuzberg.attributes, rent: 850 } },
    { id: "same-flat-950", attributes: { ...kreuzberg.attributes, rent: 950 } },
    { id: "same-flat-1050", attributes: { ...kreuzberg.attributes, rent: 1050 } },
  ]);
  table(
    cheaper.ranked.map((entry, index) => ({
      rank: index + 1,
      flat: entry.id,
      score: entry.score,
    })),
  );
  check(
    "cheaper rent ranks higher with direction min",
    cheaper.ranked.map((entry) => entry.id).join() ===
      "same-flat-850,same-flat-950,same-flat-1050",
  );
  const commute = await score([
    { id: "10-min", attributes: { ...kreuzberg.attributes, commute: 10 } },
    { id: "50-min", attributes: { ...kreuzberg.attributes, commute: 50 } },
  ]);
  check(
    "shorter commute ranks higher with direction min",
    commute.ranked[0]?.id === "10-min",
    `${commute.ranked[0]?.score} vs ${commute.ranked[1]?.score}`,
  );

  console.log("\n## Trade-off between the top two\n");
  const [first, second] = field.ranked;
  const margin = (first?.score ?? 0) - (second?.score ?? 0);
  console.log(
    `${first?.id} ${first?.score} vs ${second?.id} ${second?.score}  ·  margin ${margin.toFixed(3)}`,
  );
  for (const entry of field.ranked.slice(0, 2)) {
    console.log(`${entry.id}: ${JSON.stringify(entry.parts)}`);
  }

  console.log("\n## Boolean attributes\n");
  const booleanPets = await score([
    {
      id: "pets-as-boolean",
      attributes: { ...base, rent: 1200, commute: 20, size: 60, pets: true },
    },
  ]);
  console.log(
    booleanPets.rejected[0]
      ? `rejected: ${booleanPets.rejected[0].reasons.join("; ")}`
      : `ranked with ${booleanPets.ranked[0]?.unverified.join(",")} unverified`,
  );

  console.log(
    `\n${failures === 0 ? "OK" : "FAILED"}: ${checks - failures}/${checks} checks passed\n`,
  );
  if (failures > 0) process.exitCode = 1;
}

await main();
