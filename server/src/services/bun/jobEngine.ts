import { VEKTOR_JOB_GLOBALS } from "#jobs/globals.ts";
import type { JobEngine } from "#native/exec/index.d.ts";
import { createJobEngine } from "#services/jobEngine.ts";
import { getNativeExec } from "./native.ts";

export function createNativeJobEngine(maxConcurrentJobs: number) {
  let engine: Promise<JobEngine> | undefined;
  return createJobEngine(() => {
    engine ??= getNativeExec().then(
      (native) =>
        new native.JobEngine({
          maxConcurrentJobs,
          tools: ["htmlq", "pandoc", "rsvg-convert"],
          globals: VEKTOR_JOB_GLOBALS,
        }),
    );
    return engine;
  });
}
