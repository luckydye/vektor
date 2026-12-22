import { createHash } from "node:crypto";

export type WorkflowStepCache = Record<string, Record<string, unknown>>;

export type WorkflowResumeState = {
  inputs: Record<string, unknown>;
  steps: WorkflowStepCache;
};

const MAX_STEP_BYTES = 256 * 1024;
const MAX_CACHE_BYTES = 8 * 1024 * 1024;

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const entries = keys.map(
    (key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`,
  );
  return `{${entries.join(",")}}`;
}

export function stepCacheKey(
  extensionId: string,
  jobId: string,
  inputs: Record<string, unknown>,
): string {
  const canonical = JSON.stringify([extensionId, jobId, stableStringify(inputs)]);
  return createHash("sha256").update(canonical).digest("hex");
}

type StepCacheWriter = {
  record(key: string, value: Record<string, unknown>): void;
  snapshot(): WorkflowStepCache;
  droppedSteps(): number;
};

export function createStepCacheWriter(seed: WorkflowStepCache = {}): StepCacheWriter {
  const steps = new Map<string, Record<string, unknown>>();
  let bytes = 0;
  let dropped = 0;

  const writer: StepCacheWriter = {
    record(key, value) {
      if (steps.has(key)) return;
      let size: number;
      try {
        size = Buffer.byteLength(JSON.stringify(value) ?? "null", "utf8");
      } catch {
        dropped++;
        return;
      }
      if (size > MAX_STEP_BYTES || bytes + size > MAX_CACHE_BYTES) {
        dropped++;
        return;
      }
      steps.set(key, value);
      bytes += size;
    },
    snapshot() {
      return Object.fromEntries(steps);
    },
    droppedSteps() {
      return dropped;
    },
  };

  for (const [key, value] of Object.entries(seed)) writer.record(key, value);
  return writer;
}
