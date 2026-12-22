import { botChannelOf } from "#agent/toolkit/bots.ts";
import {
  rankCandidates,
  readDecisionCandidates,
  readDecisionModel,
} from "#agent/toolkit/decision.ts";
import type { VektorTool } from "#agent/toolkit/tool.ts";

export const scoreCandidates: VektorTool = {
  name: "score_candidates",
  description:
    "Rank candidates deterministically on measurable attributes, instead of judging by feel. " +
    "Use it whenever a choice comes down to comparing options (jobs, suppliers, leads) on " +
    "attributes you can extract from their descriptions: read each candidate, fill in its " +
    "attributes, and let this tool filter and order them. Leave out any attribute the source " +
    "does not state — never guess a value; the result then lists it under `assumed` and scores " +
    "it neutral rather than bad. A hard `constraint` rejects only when the attribute is " +
    "present and breaks it; a missing one leaves the candidate ranked and appears under " +
    '`unverified`, unless the constraint sets mode "strict". Soft `criteria` form a weighted ' +
    'sum. Each criterion is either numeric (normalize maps a range to 0..1, direction "min" ' +
    "when lower is better) or categorical (values maps each label to 0..1). Booleans compare " +
    'as "true" and "false" in both values and constraints. Returns rejected ' +
    "candidates with reasons, and ranked candidates with score, per-criterion parts that add " +
    "up to it, coverage, and unverified constraints. The ranking is authoritative: explain " +
    "it from `parts`, do not reorder it.",
  inputSchema: {
    type: "object",
    properties: {
      model: {
        type: "object",
        description: "The decision model: criteria and optional hard constraints.",
        properties: {
          criteria: {
            type: "array",
            items: {
              type: "object",
              properties: {
                key: { type: "string", description: "Attribute name" },
                weight: {
                  type: "number",
                  description: "Importance, any positive scale",
                },
                direction: { type: "string", enum: ["max", "min"] },
                normalize: {
                  type: "object",
                  properties: {
                    min: { type: "number" },
                    max: { type: "number" },
                  },
                  required: ["min", "max"],
                },
                values: {
                  type: "object",
                  additionalProperties: { type: "number" },
                  description: "Label to score, 0..1",
                },
              },
              required: ["key", "weight"],
            },
          },
          constraints: {
            type: "array",
            items: {
              type: "object",
              properties: {
                key: { type: "string" },
                min: { type: "number" },
                max: { type: "number" },
                in: { type: "array", items: { type: "string" } },
                mode: {
                  type: "string",
                  enum: ["lenient", "strict"],
                  description:
                    'Default "lenient": a missing value does not reject. "strict" rejects unknowns too.',
                },
              },
              required: ["key"],
            },
          },
        },
        required: ["criteria"],
      },
      candidates: {
        type: "array",
        items: {
          type: "object",
          properties: {
            id: { type: "string" },
            attributes: {
              type: "object",
              additionalProperties: true,
              description: "Attribute values extracted from the source",
            },
          },
          required: ["id", "attributes"],
        },
      },
    },
    required: ["model", "candidates"],
  },
  available: (config) => botChannelOf(config) !== null,
  run: ({ model, candidates }) =>
    rankCandidates(readDecisionModel(model), readDecisionCandidates(candidates)),
};
