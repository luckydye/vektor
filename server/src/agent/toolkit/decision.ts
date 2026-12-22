export type DecisionCriterion = {
  key: string;
  weight: number;
  direction?: "max" | "min";
  normalize?: { min: number; max: number };
  values?: Record<string, number>;
};

export type DecisionConstraint = {
  key: string;
  min?: number;
  max?: number;
  in?: string[];
  /** "lenient" (default) leaves a candidate without evidence for the constraint in the
   *  ranking and reports it as unverified; "strict" rejects it. */
  mode?: "lenient" | "strict";
};

export type DecisionModel = {
  criteria: DecisionCriterion[];
  constraints: DecisionConstraint[];
};

export type DecisionCandidate = {
  id: string;
  attributes: Record<string, unknown>;
};

export type RankedCandidate = {
  id: string;
  score: number;
  coverage: number;
  parts: Record<string, number>;
  assumed: string[];
  unverified: string[];
};

export type RejectedCandidate = {
  id: string;
  reasons: string[];
};

export type DecisionResult = {
  ranked: RankedCandidate[];
  rejected: RejectedCandidate[];
};

/** A candidate that lacks an attribute scores this, so missing evidence is never
 *  treated as "bad" or "good" — it is listed in `assumed` instead. */
const NEUTRAL_SCORE = 0.5;

function round(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readScore(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`${label} must be a finite number`);
  }
  return value;
}

function readCriterion(raw: unknown, index: number): DecisionCriterion {
  if (!isRecord(raw)) throw new Error(`criteria[${index}] must be an object`);
  const key = raw.key;
  if (typeof key !== "string" || !key.trim()) {
    throw new Error(`criteria[${index}].key must be a non-empty string`);
  }
  const weight = readScore(raw.weight, `criteria[${index}].weight`);
  if (weight < 0) throw new Error(`criteria[${index}].weight must not be negative`);

  const normalize = raw.normalize;
  const values = raw.values;
  if (normalize !== undefined && values !== undefined) {
    throw new Error(`criterion "${key}" needs either normalize or values, not both`);
  }
  if (normalize === undefined && values === undefined) {
    throw new Error(
      `criterion "${key}" needs normalize (numeric) or values (categorical)`,
    );
  }

  if (normalize !== undefined) {
    if (!isRecord(normalize)) {
      throw new Error(`criterion "${key}": normalize must be { min, max }`);
    }
    const min = readScore(normalize.min, `criterion "${key}": normalize.min`);
    const max = readScore(normalize.max, `criterion "${key}": normalize.max`);
    if (max <= min)
      throw new Error(`criterion "${key}": normalize.max must exceed normalize.min`);
    const direction = raw.direction;
    if (direction !== undefined && direction !== "max" && direction !== "min") {
      throw new Error(`criterion "${key}": direction must be "max" or "min"`);
    }
    return { key, weight, normalize: { min, max }, ...(direction ? { direction } : {}) };
  }

  if (raw.direction !== undefined) {
    throw new Error(`criterion "${key}": direction applies to normalize, not values`);
  }
  if (!isRecord(values)) throw new Error(`criterion "${key}": values must be an object`);
  const mapped: Record<string, number> = {};
  for (const [label, score] of Object.entries(values)) {
    const value = readScore(score, `criterion "${key}": values["${label}"]`);
    if (value < 0 || value > 1) {
      throw new Error(`criterion "${key}": values["${label}"] must be between 0 and 1`);
    }
    mapped[label] = value;
  }
  return { key, weight, values: mapped };
}

function readConstraint(raw: unknown, index: number): DecisionConstraint {
  if (!isRecord(raw)) throw new Error(`constraints[${index}] must be an object`);
  const key = raw.key;
  if (typeof key !== "string" || !key.trim()) {
    throw new Error(`constraints[${index}].key must be a non-empty string`);
  }
  const constraint: DecisionConstraint = { key };
  if (raw.min !== undefined)
    constraint.min = readScore(raw.min, `constraint "${key}": min`);
  if (raw.max !== undefined)
    constraint.max = readScore(raw.max, `constraint "${key}": max`);
  if (raw.mode !== undefined) {
    if (raw.mode !== "lenient" && raw.mode !== "strict") {
      throw new Error(`constraint "${key}": mode must be "lenient" or "strict"`);
    }
    constraint.mode = raw.mode;
  }
  if (raw.in !== undefined) {
    if (!Array.isArray(raw.in) || !raw.in.length) {
      throw new Error(`constraint "${key}": in must be a non-empty array of strings`);
    }
    constraint.in = raw.in.map((entry) => {
      if (typeof entry !== "string" || !entry.trim()) {
        throw new Error(`constraint "${key}": in must contain non-empty strings`);
      }
      return entry;
    });
  }
  if (constraint.min === undefined && constraint.max === undefined && !constraint.in) {
    throw new Error(`constraint "${key}" needs min, max or in`);
  }
  if (
    constraint.min !== undefined &&
    constraint.max !== undefined &&
    constraint.min > constraint.max
  ) {
    throw new Error(`constraint "${key}": min must not exceed max`);
  }
  return constraint;
}

export function readDecisionModel(raw: unknown): DecisionModel {
  if (!isRecord(raw)) throw new Error("model must be an object");
  if (!Array.isArray(raw.criteria) || !raw.criteria.length) {
    throw new Error("model.criteria must be a non-empty array");
  }
  const criteria = raw.criteria.map(readCriterion);
  const keys = new Set<string>();
  for (const criterion of criteria) {
    if (keys.has(criterion.key))
      throw new Error(`criterion "${criterion.key}" is repeated`);
    keys.add(criterion.key);
  }
  const totalWeight = criteria.reduce((sum, criterion) => sum + criterion.weight, 0);
  if (totalWeight <= 0)
    throw new Error("model.criteria weights must add up to more than zero");

  const constraints = raw.constraints === undefined ? [] : raw.constraints;
  if (!Array.isArray(constraints)) throw new Error("model.constraints must be an array");
  return { criteria, constraints: constraints.map(readConstraint) };
}

export function readDecisionCandidates(raw: unknown): DecisionCandidate[] {
  if (!Array.isArray(raw) || !raw.length) {
    throw new Error("candidates must be a non-empty array");
  }
  const seen = new Set<string>();
  return raw.map((entry, index) => {
    if (!isRecord(entry)) throw new Error(`candidates[${index}] must be an object`);
    const id = entry.id;
    if (typeof id !== "string" || !id.trim()) {
      throw new Error(`candidates[${index}].id must be a non-empty string`);
    }
    if (seen.has(id)) throw new Error(`candidate id "${id}" is repeated`);
    seen.add(id);
    if (!isRecord(entry.attributes)) {
      throw new Error(`candidates[${index}].attributes must be an object`);
    }
    return { id, attributes: entry.attributes };
  });
}

function describe(value: unknown): string {
  return typeof value === "string" ? JSON.stringify(value) : String(value);
}

type ConstraintCheck =
  | { kind: "pass" }
  | { kind: "violation"; reason: string }
  | { kind: "unknown" };

function constraintCheck(
  constraint: DecisionConstraint,
  attributes: Record<string, unknown>,
): ConstraintCheck {
  const value = attributes[constraint.key];
  if (value === undefined || value === null) return { kind: "unknown" };

  if (constraint.in) {
    if (typeof value === "object") {
      throw new Error(`attribute "${constraint.key}" must be a string or number`);
    }
    const allowed = constraint.in.map((entry) => entry.trim().toLowerCase());
    if (!allowed.includes(String(value).trim().toLowerCase())) {
      return {
        kind: "violation",
        reason: `${constraint.key} is ${describe(value)}, not one of ${constraint.in.join(", ")}`,
      };
    }
  }

  if (constraint.min !== undefined || constraint.max !== undefined) {
    if (typeof value !== "number" || !Number.isFinite(value)) {
      throw new Error(`attribute "${constraint.key}" must be a number`);
    }
    if (constraint.min !== undefined && value < constraint.min) {
      return {
        kind: "violation",
        reason: `${constraint.key} is ${value}, below ${constraint.min}`,
      };
    }
    if (constraint.max !== undefined && value > constraint.max) {
      return {
        kind: "violation",
        reason: `${constraint.key} is ${value}, above ${constraint.max}`,
      };
    }
  }
  return { kind: "pass" };
}

function criterionScore(
  criterion: DecisionCriterion,
  attributes: Record<string, unknown>,
): number | null {
  const value = attributes[criterion.key];
  if (value === undefined || value === null) return null;

  if (criterion.normalize) {
    if (typeof value !== "number" || !Number.isFinite(value)) {
      throw new Error(`attribute "${criterion.key}" must be a number`);
    }
    const { min, max } = criterion.normalize;
    const ratio = Math.min(1, Math.max(0, (value - min) / (max - min)));
    return criterion.direction === "min" ? 1 - ratio : ratio;
  }

  if (typeof value === "object") {
    throw new Error(`attribute "${criterion.key}" must be a string, number or boolean`);
  }
  // An unmapped label is missing evidence, not a low score: report it as assumed.
  return criterion.values?.[String(value)] ?? null;
}

export function rankCandidates(
  model: DecisionModel,
  candidates: DecisionCandidate[],
): DecisionResult {
  const totalWeight = model.criteria.reduce(
    (sum, criterion) => sum + criterion.weight,
    0,
  );
  const ranked: RankedCandidate[] = [];
  const rejected: RejectedCandidate[] = [];

  for (const candidate of candidates) {
    const reasons: string[] = [];
    const unverified: string[] = [];
    for (const constraint of model.constraints) {
      const checked = constraintCheck(constraint, candidate.attributes);
      if (checked.kind === "violation") reasons.push(checked.reason);
      else if (checked.kind === "unknown") {
        if (constraint.mode === "strict") reasons.push(`${constraint.key} is unknown`);
        else unverified.push(constraint.key);
      }
    }
    if (reasons.length) {
      rejected.push({ id: candidate.id, reasons });
      continue;
    }

    const parts: Record<string, number> = {};
    const assumed: string[] = [];
    let knownWeight = 0;
    let score = 0;
    for (const criterion of model.criteria) {
      const matched = criterionScore(criterion, candidate.attributes);
      const known = matched !== null;
      const value = known ? matched : NEUTRAL_SCORE;
      if (known) knownWeight += criterion.weight;
      else assumed.push(criterion.key);
      const contribution = (criterion.weight * value) / totalWeight;
      parts[criterion.key] = round(contribution);
      score += contribution;
    }

    ranked.push({
      id: candidate.id,
      score: round(score),
      coverage: round(knownWeight / totalWeight),
      parts,
      assumed,
      unverified,
    });
  }

  ranked.sort(
    (a, b) => b.score - a.score || b.coverage - a.coverage || a.id.localeCompare(b.id),
  );
  return { ranked, rejected };
}
