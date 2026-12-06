import type { Attribution } from "#acl/apps.ts";
import type { Platform } from "#platform/platform.ts";

export type Capability = (...args: never[]) => unknown;

export type CapabilityTable = Record<string, Capability>;

export interface JobRunContext {
  platform: Platform;
  spaceId: string;
  jobId: string;
  initiatedByUserId: string | null;
  attribution: Attribution;
  inputs: Record<string, unknown>;
  runner?: string;
  onLog: (message: string) => void;
  signal?: AbortSignal;
  timeoutMs?: number;
  extraCapabilities?: CapabilityTable;
}

export interface JobExecution {
  result: Promise<Record<string, unknown>>;
  touch(): void;
}
