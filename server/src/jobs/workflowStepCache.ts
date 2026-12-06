import { createHash } from "node:crypto";
import { decryptSecret, encryptSecret } from "#db/secretsCrypto.ts";
import { appLogger } from "#observability/logger.ts";
import type { Platform } from "#platform/platform.ts";
import {
  readWorkflowArtifact,
  workflowArtifactKey,
  writeWorkflowArtifact,
} from "./workflowArtifacts.ts";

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

export function coerceStepCache(value: unknown): WorkflowStepCache {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out: WorkflowStepCache = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (entry && typeof entry === "object" && !Array.isArray(entry)) {
      out[key] = entry as Record<string, unknown>;
    }
  }
  return out;
}

export type StepCacheWriter = {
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

type EncryptedArtifact = {
  v: 1;
  ciphertext: string;
  iv: string;
  authTag: string;
};

function isEncryptedArtifact(value: unknown): value is EncryptedArtifact {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return (
    record.v === 1 &&
    typeof record.ciphertext === "string" &&
    typeof record.iv === "string" &&
    typeof record.authTag === "string"
  );
}

export function sealResumeState(state: WorkflowResumeState): EncryptedArtifact {
  return { v: 1, ...encryptSecret(JSON.stringify(state)) };
}

export function openResumeState(value: unknown): WorkflowResumeState | null {
  if (!isEncryptedArtifact(value)) return null;
  try {
    const parsed: unknown = JSON.parse(decryptSecret(value));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    const inputs =
      record.inputs && typeof record.inputs === "object" && !Array.isArray(record.inputs)
        ? (record.inputs as Record<string, unknown>)
        : {};
    return { inputs, steps: coerceStepCache(record.steps) };
  } catch {
    return null;
  }
}

export async function writeRunResumeState(
  platform: Platform,
  spaceId: string,
  runId: string,
  state: WorkflowResumeState,
): Promise<void> {
  try {
    await writeWorkflowArtifact(
      platform,
      spaceId,
      runId,
      "resume",
      sealResumeState(state),
    );
  } catch (error) {
    appLogger.warn("Failed to persist workflow resume state", { runId, error });
  }
}

export async function readRunResumeState(
  platform: Platform,
  spaceId: string,
  runId: string,
): Promise<WorkflowResumeState | null> {
  const value = await readWorkflowArtifact<unknown>(
    platform,
    spaceId,
    workflowArtifactKey(runId, "resume"),
  );
  return openResumeState(value);
}
