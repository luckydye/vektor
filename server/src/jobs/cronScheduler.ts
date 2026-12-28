import { verifyAccess } from "#acl/guards.ts";
import { createJobToken } from "#acl/jobToken.ts";
import { Permission, ResourceType } from "#acl/permissions.ts";
import { assertTriggersEnabled } from "#acl/propertyTriggers.ts";
import { getLocalOrigin } from "#config";
import { invoke } from "#core/client.ts";
import type { WorkflowSchedule } from "#core/types.ts";
import { agentPrompt } from "#jobs/runtime/agentCapability.ts";
import { appLogger } from "#observability/logger.ts";
import type { Services } from "#services/services.ts";
import type { SpaceWork } from "#services/spaceWorkType.ts";
import { startWorkflowRun } from "./workflowRuns.ts";
import { parseWorkflowScheduleInputs } from "./workflowSchedules.ts";

export const workflowScheduleWork: SpaceWork = {
  name: "workflow schedules",
  async run(services, spaceId) {
    for (const schedule of await invoke(spaceId, "schedules.claimDue")) {
      void runScheduledWorkflow(services, spaceId, schedule);
    }
  },
  nextAt: (_platform, spaceId) => invoke(spaceId, "schedules.nextAt"),
};

async function runScheduledWorkflow(
  services: Services,
  spaceId: string,
  schedule: WorkflowSchedule,
): Promise<void> {
  appLogger.info("Firing scheduled workflow", {
    spaceId,
    scheduleId: schedule.id,
    documentId: schedule.documentId,
  });

  try {
    if (schedule.prompt !== null) {
      await runAgentSchedule(services, spaceId, { ...schedule, prompt: schedule.prompt });
      return;
    }
    const { documentId } = schedule;
    if (documentId === null) {
      throw new Error("Schedule has neither a workflow nor a prompt");
    }

    const latestRunId =
      schedule.cronExpression === null
        ? null
        : await invoke(spaceId, "runs.latestForDoc", { documentId });
    if (latestRunId) {
      const latestRun = await invoke(spaceId, "runs.get", { runId: latestRunId });
      if (
        latestRun &&
        (latestRun.status === "pending" || latestRun.status === "running")
      ) {
        appLogger.warn(
          "Skipping scheduled workflow run — previous run still in progress",
          {
            spaceId,
            scheduleId: schedule.id,
            documentId,
            runId: latestRunId,
          },
        );
        return;
      }
    }

    if (schedule.sourceDocumentId) {
      await assertTriggersEnabled(services, spaceId);
    }
    await verifyAccess(
      services,
      spaceId,
      { type: ResourceType.DOCUMENT, id: documentId },
      schedule.createdBy,
      Permission.EDITOR,
    );

    await startWorkflowRun(services, spaceId, documentId, {
      initiatedByUserId: schedule.createdBy,
      sourceExtensionId: null,
      runtimeInputs: parseWorkflowScheduleInputs(schedule),
    });
  } catch (error) {
    appLogger.error("Scheduled workflow failed", {
      spaceId,
      scheduleId: schedule.id,
      documentId: schedule.documentId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

async function runAgentSchedule(
  services: Pick<Services, "authDb" | "fetchApi" | "identity">,
  spaceId: string,
  schedule: WorkflowSchedule & { prompt: string },
): Promise<void> {
  await verifyAccess(
    services,
    spaceId,
    { type: ResourceType.SPACE, id: spaceId },
    schedule.createdBy,
    Permission.VIEWER,
  );
  await agentPrompt(schedule.prompt, {
    fetchApi: services.fetchApi,
    origin: getLocalOrigin(),
    spaceId,
    token: createJobToken(spaceId, schedule.createdBy, {
      app: "agent",
    }),
    sessionId: schedule.sessionId ?? undefined,
    onLog: () => {},
  });
}
