import type { Attribution } from "#acl/apps.ts";
import { isIntegratedRunnerEnabled } from "#config";
import { extractFile } from "#extensions/manifest.ts";
import { jobRunner } from "#runners/runners.ts";
import type { EngineJob, Services } from "#services/services.ts";
import { persistOutputBlobs } from "./outputBlobs.ts";
import { createCapabilities } from "./runtime/capabilities.ts";

export interface JobContext {
  spaceId: string;
  initiatedByUserId: string | null;
  accountsOf?: string | null;
  attribution: Attribution;
  /** The runner or node to use, by name. */
  runner?: string;
  onLog: (message: string) => void;
  signal?: AbortSignal;
}

/** A script with everything Vektor lets it do in a space. */
export function vektorJob(
  services: Pick<Services, "fetch" | "fetchApi" | "imageTransformer" | "mailer">,
  source: { script: string; jobId: string; inputs: Record<string, unknown> },
  context: JobContext,
): EngineJob {
  const { spaceId, initiatedByUserId, runner, onLog } = context;
  const capabilities = createCapabilities(services, { ...context, jobId: source.jobId });
  return {
    script: source.script,
    inputs: source.inputs,
    runner:
      runner !== undefined || !isIntegratedRunnerEnabled()
        ? jobRunner(services.fetch, { spaceId, userId: initiatedByUserId, runner })
        : undefined,
    host: {
      call(name, args) {
        if (!Object.hasOwn(capabilities, name)) {
          throw new Error(`"${name}" is not available in this job`);
        }
        return capabilities[name](...(args as never[]));
      },
      log: onLog,
      publish: (outputs) => persistOutputBlobs(spaceId, outputs),
    },
  };
}

export interface ExtensionJob {
  package: Buffer;
  entry: string;
  jobId: string;
  inputs: Record<string, unknown>;
}

export function extensionJob(
  services: Pick<Services, "fetch" | "fetchApi" | "imageTransformer" | "mailer">,
  source: ExtensionJob,
  context: JobContext,
): EngineJob {
  const script = extractFile(source.package, source.entry);
  if (!script) throw new Error(`Job entry not found in zip: ${source.entry}`);
  return vektorJob(
    services,
    {
      script: script.toString("utf8"),
      jobId: source.jobId,
      inputs: { ...source.inputs, jobId: crypto.randomUUID(), spaceId: context.spaceId },
    },
    context,
  );
}

export async function runJob(
  services: Pick<Services, "fetch" | "fetchApi" | "imageTransformer" | "mailer" | "jobs">,
  source: ExtensionJob,
  context: JobContext,
): Promise<Record<string, unknown>> {
  return await services.jobs.run(extensionJob(services, source, context), context.signal);
}
