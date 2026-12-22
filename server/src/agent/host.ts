import type { AgentHost } from "#agent/core.ts";

import { reserveAITokens } from "#ai/usage.ts";
import { getExtensionPackage } from "#extensions/store.ts";
import { runJob } from "#jobs/run.ts";
import type { Platform } from "#platform/platform.ts";

function textOutput(outputs: Record<string, unknown>, key: string): string {
  const value = outputs[key];
  if (typeof value === "string") return value;
  if (value && typeof value === "object" && "value" in value) {
    return String((value as { value: unknown }).value ?? "");
  }
  return "";
}

export function createAgentHost(platform: Platform): AgentHost {
  return {
    async reserveAITokens(spaceId, inputTokens) {
      return reserveAITokens({ platform, spaceId }, inputTokens);
    },

    async runIntegrationCommand({ command, spaceId, userId, args }) {
      const zipBuffer = await getExtensionPackage(
        { platform, spaceId },
        command.extensionId,
      );
      if (!zipBuffer) {
        return {
          stdout: "",
          stderr: `${command.name}: extension package not found\n`,
          exitCode: 127,
        };
      }

      try {
        const outputs = await runJob(
          platform,
          {
            package: zipBuffer,
            entry: command.entry,
            jobId: command.jobId,
            inputs: { args, provider: command.providerId },
          },
          {
            spaceId,
            initiatedByUserId: userId,
            attribution: { app: "agent" },
            onLog: () => {},
          },
        );

        const exitCodeRaw = textOutput(outputs, "exitCode");
        return {
          stdout: textOutput(outputs, "stdout"),
          stderr: textOutput(outputs, "stderr"),
          exitCode: Number(exitCodeRaw) || 0,
        };
      } catch (error) {
        return {
          stdout: "",
          stderr: `${command.name}: ${error instanceof Error ? error.message : String(error)}\n`,
          exitCode: 1,
        };
      }
    },
  };
}
