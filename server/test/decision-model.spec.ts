import { describe, expect, test } from "vitest";
import { fetchApiByUrl } from "#agent/toolkit/api.ts";
import type { ToolConfig } from "#agent/toolkit/config.ts";
import { callTool, listTools } from "#agent/tools/index.ts";
import { nativePdfReader } from "#services/bun/pdf.ts";
import { services } from "./helpers/services.ts";

function jobTokenFor(principal: string): string {
  const payload = Buffer.from(JSON.stringify({ user_id: principal })).toString(
    "base64url",
  );
  return `header.${payload}.signature`;
}

const botConfig: ToolConfig = {
  fetch: services.fetch,
  pdf: nativePdfReader,
  fetchApi: fetchApiByUrl,
  apiUrl: "https://vektor.example.test",
  spaceId: "space-test",
  jobToken: jobTokenFor("bot:channel-1"),
};

const userConfig: ToolConfig = {
  fetch: services.fetch,
  pdf: nativePdfReader,
  fetchApi: fetchApiByUrl,
  apiUrl: "https://vektor.example.test",
  spaceId: "space-test",
  jobToken: jobTokenFor("user-1"),
};

const model = {
  criteria: [
    { key: "salary", weight: 25, normalize: { min: 40_000, max: 100_000 } },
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

type Case = {
  name: string;
  candidate: { id: string; attributes: Record<string, unknown> };
  expected: "reject" | "rank";
  reason?: string;
  unverified?: string[];
};

const cases: Case[] = [
  {
    name: "rejects a remote job below the salary floor",
    candidate: {
      id: "cheap",
      attributes: {
        salary: 45_000,
        remote: "remote",
        location: "remote",
        relocation: 0,
        position: "engineering",
      },
    },
    expected: "reject",
    reason: "salary is 45000, below 60000",
  },
  {
    name: "rejects a well-paid job that requires relocation",
    candidate: {
      id: "relocate",
      attributes: {
        salary: 90_000,
        remote: "remote",
        location: "Germany",
        relocation: 1,
        position: "engineering",
      },
    },
    expected: "reject",
    reason: "relocation is 1, above 0",
  },
  {
    name: "rejects a job outside the allowed position",
    candidate: {
      id: "sales",
      attributes: {
        salary: 100_000,
        remote: "remote",
        location: "remote",
        relocation: 0,
        position: "sales",
      },
    },
    expected: "reject",
    reason: 'position is "sales", not one of engineering',
  },
  {
    name: "ranks a job it cannot check, flagging the unverified constraint",
    candidate: {
      id: "unknown-location",
      attributes: {
        salary: 80_000,
        remote: "remote",
        relocation: 0,
        position: "engineering",
      },
    },
    expected: "rank",
    unverified: ["location"],
  },
  {
    name: "ranks an on-model job on top",
    candidate: {
      id: "rust-remote",
      attributes: {
        salary: 70_000,
        remote: "remote",
        location: "remote",
        relocation: 0,
        position: "engineering",
        challenge: "high",
        culture: "high",
        growth: "high",
      },
    },
    expected: "rank",
  },
  {
    name: "ranks a weaker job lower",
    candidate: {
      id: "hybrid",
      attributes: {
        salary: 75_000,
        remote: "hybrid",
        location: "Germany",
        relocation: 0,
        position: "engineering",
        challenge: "high",
        culture: "medium",
      },
    },
    expected: "rank",
  },
];

async function score(candidates: unknown) {
  return await callTool(botConfig, "score_candidates", { model, candidates });
}

describe("score_candidates", () => {
  test("is offered to bots but not to other agents", async () => {
    const botTools = listTools(botConfig);
    expect(botTools.map((tool) => tool.name)).toContain("score_candidates");
    const userTools = listTools(userConfig);
    expect(userTools.map((tool) => tool.name)).not.toContain("score_candidates");
  });

  test("applies each case to the model", async () => {
    for (const entry of cases) {
      const result = (await score([entry.candidate])) as {
        ranked: Array<{
          id: string;
          score: number;
          assumed: string[];
          unverified: string[];
        }>;
        rejected: Array<{ id: string; reasons: string[] }>;
      };
      if (entry.expected === "reject") {
        expect(result.ranked, entry.name).toEqual([]);
        expect(result.rejected[0]?.reasons, entry.name).toContain(entry.reason);
      } else {
        expect(result.rejected, entry.name).toEqual([]);
        expect(result.ranked[0]?.id, entry.name).toBe(entry.candidate.id);
        expect(result.ranked[0]?.unverified, entry.name).toEqual(entry.unverified ?? []);
      }
    }
  });

  test("orders the full field and explains each score", async () => {
    const result = (await score(cases.map((entry) => entry.candidate))) as {
      ranked: Array<{
        id: string;
        score: number;
        coverage: number;
        parts: Record<string, number>;
        assumed: string[];
        unverified: string[];
      }>;
      rejected: Array<{ id: string }>;
    };

    expect(result.ranked.map((entry) => entry.id)).toEqual([
      "rust-remote",
      "unknown-location",
      "hybrid",
    ]);
    expect(result.rejected.map((entry) => entry.id)).toEqual([
      "cheap",
      "relocate",
      "sales",
    ]);

    const [top] = result.ranked;
    const hybrid = result.ranked.find((entry) => entry.id === "hybrid");
    const unchecked = result.ranked.find((entry) => entry.id === "unknown-location");
    expect(top?.score).toBeGreaterThan(hybrid?.score ?? 0);
    for (const entry of result.ranked) {
      const summed = Object.values(entry.parts).reduce((sum, part) => sum + part, 0);
      expect(summed).toBeCloseTo(entry.score, 3);
    }
    expect(top?.coverage).toBe(1);
    expect(hybrid?.coverage).toBe(0.9);
    expect(hybrid?.assumed).toEqual(["growth"]);
    expect(unchecked?.unverified).toEqual(["location"]);
  });

  test("rejects a missing constraint value only when the constraint is strict", async () => {
    const candidate = {
      id: "no-salary",
      attributes: {
        remote: "remote",
        location: "remote",
        relocation: 0,
        position: "engineering",
      },
    };
    const model = {
      criteria: [{ key: "remote", weight: 1, values: { onsite: 0, remote: 1 } }],
      constraints: [{ key: "salary", min: 60_000, mode: "strict" }],
    };
    const result = (await callTool(botConfig, "score_candidates", {
      model,
      candidates: [candidate],
    })) as { ranked: unknown[]; rejected: Array<{ reasons: string[] }> };

    expect(result.ranked).toEqual([]);
    expect(result.rejected[0]?.reasons).toEqual(["salary is unknown"]);
  });

  test("never treats missing evidence as a bad score", async () => {
    const result = (await score([
      {
        id: "no-culture-signal",
        attributes: {
          salary: 100_000,
          remote: "remote",
          location: "remote",
          relocation: 0,
          position: "engineering",
          challenge: "high",
        },
      },
    ])) as { ranked: Array<{ assumed: string[]; parts: Record<string, number> }> };

    const ranked = result.ranked[0];
    expect(ranked?.assumed).toEqual(["culture", "growth"]);
    expect(ranked?.parts.culture).toBeCloseTo(0.1, 3);
  });
});
