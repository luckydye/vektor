/**
 * Evaluation run for the bot decision model.
 *
 *   cd server && bun test/decision-eval.ts
 *
 * Cases are job postings already reduced to attributes, the way a bot's extraction
 * step would hand them over. Expected verdicts come from the model, not from the
 * tool, so a change in scoring behaviour shows up as a failure here.
 */
import { fetchApiByUrl } from "#agent/toolkit/api.ts";
import { callTool } from "#agent/tools/index.ts";

const config = {
  fetchApi: fetchApiByUrl,
  apiUrl: "https://vektor.example.test",
  spaceId: "space-test",
  jobToken: `header.${Buffer.from(JSON.stringify({ user_id: "bot:jobs" })).toString("base64url")}.sig`,
};

const model = {
  criteria: [
    { key: "salary", weight: 25, normalize: { min: 50_000, max: 100_000 } },
    { key: "remote", weight: 25, values: { onsite: 0, hybrid: 0.5, remote: 1 } },
    { key: "challenge", weight: 20, values: { low: 0, medium: 0.5, high: 1 } },
    { key: "culture", weight: 20, values: { low: 0, medium: 0.5, high: 1 } },
    { key: "growth", weight: 10, values: { low: 0, medium: 0.5, high: 1 } },
  ],
  constraints: [
    { key: "salary", min: 60_000 },
    { key: "location", in: ["Germany", "Remote"] },
    { key: "relocation", max: 0 },
    { key: "position", in: ["engineering"] },
  ],
};

type Posting = {
  id: string;
  attributes: Record<string, unknown>;
  expected: { verdict: "reject"; reason?: string } | { verdict: "rank" };
};

// A clean posting: every attribute stated, every constraint met.
const base = { location: "Germany", relocation: 0, position: "engineering" };

const postings: Posting[] = [
  {
    id: "acme-senior",
    attributes: {
      ...base,
      salary: 85_000,
      remote: "remote",
      challenge: "high",
      culture: "medium",
      growth: "high",
    },
    expected: { verdict: "rank" },
  },
  {
    id: "startup-rust",
    attributes: {
      ...base,
      salary: 70_000,
      remote: "remote",
      challenge: "high",
      culture: "high",
      growth: "high",
    },
    expected: { verdict: "rank" },
  },
  {
    id: "enterprise-legacy",
    attributes: {
      ...base,
      salary: 95_000,
      remote: "hybrid",
      challenge: "low",
      culture: "medium",
      growth: "high",
    },
    expected: { verdict: "rank" },
  },
  {
    id: "onsite-graphics",
    attributes: {
      ...base,
      salary: 90_000,
      remote: "onsite",
      challenge: "high",
      culture: "high",
      growth: "medium",
    },
    expected: { verdict: "rank" },
  },
  {
    // The poster says nothing beyond the hard facts: should rank, but on low coverage.
    id: "salary-and-location-only",
    attributes: { ...base, salary: 62_000, remote: "remote" },
    expected: { verdict: "rank" },
  },
  {
    id: "below-floor",
    attributes: { ...base, salary: 45_000, remote: "remote" },
    expected: { verdict: "reject", reason: "salary is 45000, below 60000" },
  },
  {
    id: "must-relocate",
    attributes: { ...base, salary: 100_000, remote: "remote", relocation: 1 },
    expected: { verdict: "reject", reason: "relocation is 1, above 0" },
  },
  {
    id: "sales-role",
    attributes: { ...base, salary: 100_000, remote: "remote", position: "sales" },
    expected: {
      verdict: "reject",
      reason: 'position is "sales", not one of engineering',
    },
  },
  {
    // The posting never names a salary: it ranks, but the salary floor is unverified.
    id: "salary-undisclosed",
    attributes: { ...base, remote: "remote", challenge: "high", culture: "high" },
    expected: { verdict: "rank" },
  },
  {
    id: "location-variant",
    attributes: { ...base, salary: 80_000, remote: "remote", location: "Remote (EU)" },
    expected: {
      verdict: "reject",
      reason: 'location is "Remote (EU)", not one of Germany, Remote',
    },
  },
];

const clean = postings.filter((posting) => posting.expected.verdict === "rank");

type Ranked = { id: string; score: number; coverage: number; assumed: string[] };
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
  const rows: Array<Record<string, string | number>> = [];
  for (const posting of postings) {
    const result = await score([posting]);
    const ranked = result.ranked[0];
    const rejection = result.rejected[0];
    const actual = ranked ? "rank" : "reject";
    const detail = ranked
      ? `score ${ranked.score} · coverage ${ranked.coverage}`
      : (rejection?.reasons.join("; ") ?? "");
    const ok =
      posting.expected.verdict === actual &&
      (posting.expected.verdict !== "reject" ||
        posting.expected.reason === undefined ||
        rejection?.reasons.includes(posting.expected.reason) === true);
    check(`${posting.id}: ${actual}`, ok, detail);
    rows.push({
      posting: posting.id,
      expected: posting.expected.verdict,
      actual,
      detail,
    });
  }

  const undisclosed = postings.find((posting) => posting.id === "salary-undisclosed");
  const strict = await score(
    [{ id: "salary-undisclosed", attributes: undisclosed?.attributes }],
    {
      ...model,
      constraints: model.constraints.map((constraint) =>
        constraint.key === "salary" ? { ...constraint, mode: "strict" } : constraint,
      ),
    },
  );
  check(
    'mode "strict" restores rejection of an unverifiable hard constraint',
    strict.rejected[0]?.reasons.includes("salary is unknown") === true,
  );

  console.log("\n## Ranking\n");
  const field = await score(
    clean.map((posting) => ({ id: posting.id, attributes: posting.attributes })),
  );
  table(
    field.ranked.map((entry, index) => ({
      rank: index + 1,
      posting: entry.id,
      score: entry.score,
      coverage: entry.coverage,
      assumed: entry.assumed.join(", ") || "—",
    })),
  );
  check(
    "best score goes to the strongest match",
    field.ranked[0]?.id === "startup-rust",
    field.ranked[0]?.id,
  );
  check(
    "cheapest of the three top scorers ranks below the other two",
    field.ranked.slice(0, 2).every((entry) => entry.id !== "enterprise-legacy"),
  );
  check(
    "a posting with no soft evidence lands mid-field, not last",
    (field.ranked.findIndex((entry) => entry.id === "salary-and-location-only") ?? -1) >
      0 && field.ranked.at(-1)?.id !== "salary-and-location-only",
  );
  check(
    "under-measured posting reports what it assumed",
    field.ranked
      .find((entry) => entry.id === "salary-and-location-only")
      ?.assumed.join(",") === "challenge,culture,growth",
  );
  check(
    "a posting without a salary ranks, with the salary floor unverified",
    field.ranked.some((entry) => entry.id === "salary-undisclosed") &&
      field.ranked
        .find((entry) => entry.id === "salary-undisclosed")
        ?.unverified.includes("salary") === true,
  );

  console.log("\n## Invariance\n");
  const reversed = await score(
    [...clean]
      .reverse()
      .map((posting) => ({ id: posting.id, attributes: posting.attributes })),
  );
  check(
    "candidate order does not change the ranking",
    reversed.ranked.map((entry) => entry.id).join() ===
      field.ranked.map((entry) => entry.id).join(),
  );
  const duplicated = await score([
    { id: "copy-a", attributes: clean[1]?.attributes },
    { id: "copy-b", attributes: clean[1]?.attributes },
  ]);
  check(
    "identical attributes score identically",
    duplicated.ranked[0]?.score === duplicated.ranked[1]?.score,
  );
  check("ties fall back to id order", duplicated.ranked[0]?.id === "copy-a");

  console.log("\n## Properties\n");
  const enterprise = clean.find((posting) => posting.id === "enterprise-legacy");
  const dominated = {
    id: "enterprise-legacy-plus",
    attributes: { ...enterprise?.attributes, challenge: "medium" },
  };
  const pair = await score([
    { id: "enterprise-legacy", attributes: enterprise?.attributes },
    dominated,
  ]);
  check(
    "a candidate at least as good everywhere scores higher",
    pair.ranked[0]?.id === dominated.id,
    `${pair.ranked[0]?.id} ${pair.ranked[0]?.score} vs ${pair.ranked[1]?.score}`,
  );

  const base = clean[0];
  let improving = 0;
  for (const criterion of model.criteria) {
    const better =
      "normalize" in criterion
        ? criterion.normalize.max
        : Object.entries(criterion.values)
            .sort((a, b) => b[1] - a[1])
            .at(0)?.[0];
    const before = await score([base]);
    const after = await score([
      { id: base.id, attributes: { ...base.attributes, [criterion.key]: better } },
    ]);
    if ((after.ranked[0]?.score ?? 0) >= (before.ranked[0]?.score ?? 0)) improving += 1;
  }
  check(
    "raising any single attribute never lowers the score",
    improving === model.criteria.length,
    `${improving}/${model.criteria.length}`,
  );

  const headToHead = (result: Result) => {
    const a = result.ranked.findIndex((entry) => entry.id === "startup-rust");
    const b = result.ranked.findIndex((entry) => entry.id === "acme-senior");
    return a < b;
  };
  const withIntruder = await score([
    ...clean.map((posting) => ({ id: posting.id, attributes: posting.attributes })),
    { id: "dominated-filler", attributes: { ...base, challenge: "low", culture: "low" } },
  ]);
  check(
    "adding an unrelated candidate does not reorder the pair",
    headToHead(withIntruder) === headToHead(field),
  );

  console.log("\n## Stability of the top pick\n");
  function oneNotchWorse(
    attributes: Record<string, unknown>,
    criterion: (typeof model.criteria)[number],
  ): Record<string, unknown> | null {
    if ("normalize" in criterion) {
      const range = criterion.normalize.max - criterion.normalize.min;
      return {
        ...attributes,
        [criterion.key]: Number(attributes[criterion.key]) - range * 0.05,
      };
    }
    const labels = Object.entries(criterion.values).sort((a, b) => a[1] - b[1]);
    const index = labels.findIndex(
      ([label]) => label === String(attributes[criterion.key]),
    );
    if (index <= 0) return null;
    return { ...attributes, [criterion.key]: labels[index - 1]?.[0] };
  }
  const winner = field.ranked[0];
  const winnerPosting = clean.find((posting) => posting.id === winner?.id);
  const runnerUp = field.ranked[1];
  let flips = 0;
  let tried = 0;
  for (const criterion of model.criteria) {
    const weakened = winnerPosting
      ? oneNotchWorse(winnerPosting.attributes, criterion)
      : null;
    if (!weakened) continue;
    tried += 1;
    const compared = await score([
      { id: winnerPosting?.id ?? "winner", attributes: weakened },
      {
        id: runnerUp?.id ?? "runner-up",
        attributes: clean.find((p) => p.id === runnerUp?.id)?.attributes,
      },
    ]);
    const survivor = compared.ranked[0]?.id ?? "";
    const flipped = survivor !== winnerPosting?.id;
    if (flipped) flips += 1;
    console.log(
      `${flipped ? "flip" : "hold"}  ${criterion.key} one notch worse → ${survivor} wins`,
    );
  }
  const margin = (winner?.score ?? 0) - (runnerUp?.score ?? 0);
  console.log(
    `\nmargin #1→#2: ${margin.toFixed(3)}  ·  one-notch extraction errors that flip it: ${flips}/${tried}`,
  );
  console.log(
    margin < 0.05
      ? "  → effectively tied at these weights; the order inside that gap is not a judgement"
      : "  → leads by more than one extraction error can move",
  );

  console.log("\n## Weight sensitivity (salary 40, culture 5)\n");
  const criteria = [
    { key: "salary", weight: 40, normalize: { min: 50_000, max: 100_000 } },
    { key: "remote", weight: 25, values: { onsite: 0, hybrid: 0.5, remote: 1 } },
    { key: "challenge", weight: 20, values: { low: 0, medium: 0.5, high: 1 } },
    { key: "culture", weight: 5, values: { low: 0, medium: 0.5, high: 1 } },
    { key: "growth", weight: 10, values: { low: 0, medium: 0.5, high: 1 } },
  ];
  const reweighted = await score(
    clean.map((posting) => ({ id: posting.id, attributes: posting.attributes })),
    { ...model, criteria },
  );
  table(
    reweighted.ranked.slice(0, 3).map((entry, index) => ({
      rank: index + 1,
      posting: entry.id,
      score: entry.score,
    })),
  );
  check(
    "raising pay over culture lifts the higher-paid job to the top",
    reweighted.ranked[0]?.id === "acme-senior",
    reweighted.ranked[0]?.id,
  );

  console.log("\n## Malformed input\n");
  const guards: Array<[string, () => Promise<unknown>, string]> = [
    [
      "salary as a currency string",
      () => score([{ id: "x", attributes: { ...base, salary: "€85,000" } }]),
      'attribute "salary" must be a number',
    ],
    [
      "repeated candidate id",
      () =>
        score([
          { id: "x", attributes: base },
          { id: "x", attributes: base },
        ]),
      'candidate id "x" is repeated',
    ],
    [
      "inverted normalize range",
      () =>
        score([{ id: "x", attributes: base }], {
          ...model,
          criteria: [
            { key: "salary", weight: 25, normalize: { min: 100_000, max: 50_000 } },
          ],
        }),
      "normalize.max must exceed normalize.min",
    ],
    [
      "zero total weight",
      () =>
        score([{ id: "x", attributes: base }], {
          ...model,
          criteria: [
            { key: "salary", weight: 0, normalize: { min: 50_000, max: 100_000 } },
          ],
        }),
      "weights must add up to more than zero",
    ],
    [
      "constraint without a bound",
      () =>
        score([{ id: "x", attributes: base }], {
          ...model,
          constraints: [{ key: "remote" }],
        }),
      'constraint "remote" needs min, max or in',
    ],
  ];
  for (const [label, run, expected] of guards) {
    try {
      await run();
      check(`${label}: rejected`, false, "no error thrown");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      check(`${label}: rejected`, message.includes(expected), message);
    }
  }

  console.log(
    `\n${failures === 0 ? "OK" : "FAILED"}: ${checks - failures}/${checks} checks passed\n`,
  );
  if (failures > 0) process.exitCode = 1;
}

await main();
