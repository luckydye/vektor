import { useNavigate } from "@solidjs/router";
import { createEffect, createMemo, createSignal, For, on, onMount, Show } from "solid-js";
import { api, type WorkflowSchedule } from "#api/client.ts";
import { useInfiniteQuery } from "#composeables/query.ts";
import { confirmDialog } from "#composeables/useDialogs.ts";
import { useSpace } from "#composeables/useSpace.ts";
import { useLocale } from "#composeables/useTranslation.ts";
import { propertyValueToText } from "#documents/properties.ts";
import { formatDateTime } from "#utils/dateFormat.ts";
import { Button } from "./Button.tsx";
import { SettingsSection } from "./SettingsSection.tsx";

type WorkflowRunsPage = Awaited<ReturnType<typeof api.workflows.listRuns>>;
type WorkflowRunRow = WorkflowRunsPage["runs"][number];

interface AvailableWorkflow {
  id: string;
  title: string;
}

const WORKFLOW_RUNS_PAGE_SIZE = 25;

function statusClasses(status: string): string {
  switch (status) {
    case "success":
    case "completed":
      return "bg-green-100 text-green-700";
    case "failed":
    case "timeout":
      return "bg-red-100 text-red-700";
    case "cancelled":
      return "bg-yellow-100 text-yellow-700";
    case "running":
      return "bg-blue-100 text-blue-700";
    default:
      return "bg-neutral-100 text-neutral-600";
  }
}

export function JobsSettings() {
  const lang = useLocale();
  const { currentSpace, currentSpaceId } = useSpace();
  const navigate = useNavigate();

  const [schedules, setSchedules] = createSignal<WorkflowSchedule[]>([]);
  const [isLoadingSchedules, setIsLoadingSchedules] = createSignal(false);
  const [scheduleError, setScheduleError] = createSignal<string | null>(null);
  const [isCreatingSchedule, setIsCreatingSchedule] = createSignal(false);
  const [isSubmittingSchedule, setIsSubmittingSchedule] = createSignal(false);
  const [newScheduleDocumentId, setNewScheduleDocumentId] = createSignal("");
  const [newScheduleCron, setNewScheduleCron] = createSignal("");
  const [newScheduleTimezone, setNewScheduleTimezone] = createSignal("");

  const [availableWorkflows, setAvailableWorkflows] = createSignal<AvailableWorkflow[]>(
    [],
  );

  const {
    data: workflowRunsData,
    isLoading: isLoadingWorkflowRuns,
    error: workflowRunsQueryError,
    fetchNextPage: fetchNextWorkflowRunsPage,
    hasNextPage: hasMoreWorkflowRuns,
    isFetchingNextPage: isFetchingNextWorkflowRunsPage,
    refetch: refreshWorkflowRuns,
  } = useInfiniteQuery<WorkflowRunsPage, string | undefined>({
    queryKey: createMemo(() => ["workflow_runs", currentSpace()?.id]),
    queryFn: ({ pageParam }) =>
      api.workflows.listRuns(currentSpace()?.id ?? "", {
        limit: WORKFLOW_RUNS_PAGE_SIZE,
        cursor: pageParam,
      }),
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    initialPageParam: undefined,
    enabled: createMemo(() => !!currentSpace()?.id),
  });

  const workflowRuns = createMemo<WorkflowRunRow[]>(
    () => workflowRunsData()?.pages.flatMap((page) => page.runs) ?? [],
  );

  function workflowName(documentId: string): string {
    return availableWorkflows().find((w) => w.id === documentId)?.title ?? documentId;
  }

  function goToWorkflowRun(run: WorkflowRunRow) {
    navigate(
      `/doc/${run.documentSlug ?? run.documentId}?run=${encodeURIComponent(run.runId)}`,
    );
  }

  async function loadAvailableWorkflows() {
    const spaceId = currentSpace()?.id;
    if (!spaceId) return;
    try {
      const { documents } = await api.documents.get(spaceId, {
        type: "workflow",
        limit: 200,
      });
      setAvailableWorkflows(
        documents.map((doc) => ({
          id: doc.id,
          title: doc.properties.title
            ? propertyValueToText(doc.properties.title)
            : doc.slug,
        })),
      );
    } catch (error) {
      console.error("Failed to load workflow documents", error);
      setAvailableWorkflows([]);
    }
  }

  async function loadSchedules() {
    const spaceId = currentSpace()?.id;
    if (!spaceId) return;
    setIsLoadingSchedules(true);
    setScheduleError(null);
    try {
      const response = await api.workflows.listSchedules(spaceId);
      setSchedules(response.schedules || []);
    } catch (err) {
      setScheduleError(err instanceof Error ? err.message : "Failed to load schedules");
    } finally {
      setIsLoadingSchedules(false);
    }
  }

  function handleStartCreateSchedule() {
    setIsCreatingSchedule(true);
    setNewScheduleDocumentId("");
    setNewScheduleCron("");
    setNewScheduleTimezone("");
    setScheduleError(null);
  }

  async function handleCreateSchedule() {
    const spaceId = currentSpace()?.id;
    if (!spaceId || !newScheduleDocumentId() || !newScheduleCron().trim()) return;
    setIsSubmittingSchedule(true);
    setScheduleError(null);
    try {
      await api.workflows.createSchedule(spaceId, {
        documentId: newScheduleDocumentId(),
        cronExpression: newScheduleCron().trim(),
        ...(newScheduleTimezone().trim()
          ? { timezone: newScheduleTimezone().trim() }
          : {}),
      });
      setIsCreatingSchedule(false);
      await loadSchedules();
    } catch (err) {
      setScheduleError(err instanceof Error ? err.message : "Failed to create schedule");
    } finally {
      setIsSubmittingSchedule(false);
    }
  }

  async function handleToggleSchedule(schedule: WorkflowSchedule) {
    const spaceId = currentSpace()?.id;
    if (!spaceId) return;
    setScheduleError(null);
    try {
      await api.workflows.updateSchedule(spaceId, schedule.id, {
        enabled: !schedule.enabled,
      });
      await loadSchedules();
    } catch (err) {
      setScheduleError(err instanceof Error ? err.message : "Failed to update schedule");
    }
  }

  async function handleDeleteSchedule(scheduleId: string) {
    const spaceId = currentSpace()?.id;
    if (!spaceId) return;
    if (
      !(await confirmDialog("Delete this schedule? Run history is preserved.", {
        tone: "danger",
      }))
    )
      return;
    setScheduleError(null);
    try {
      await api.workflows.deleteSchedule(spaceId, scheduleId);
      await loadSchedules();
    } catch (err) {
      setScheduleError(err instanceof Error ? err.message : "Failed to delete schedule");
    }
  }

  function loadAll() {
    void loadAvailableWorkflows();
    void loadSchedules();
  }

  onMount(loadAll);

  createEffect(
    on(
      currentSpaceId,
      (id) => {
        if (id) loadAll();
      },
      { defer: true },
    ),
  );

  return (
    <>
      <SettingsSection
        id="scheduled-workflows"
        title="Scheduled Workflows"
        description="Workflows that run automatically on a schedule."
        icon="bolt"
        actions={
          <Show when={!isCreatingSchedule()}>
            <button
              type="button"
              onClick={handleStartCreateSchedule}
              class="button-link text-ui-sm"
            >
              + Add Schedule
            </button>
          </Show>
        }
      >
        <Show when={scheduleError()}>
          <div class="mb-3 rounded-sm border border-red-200 bg-red-50 p-2 text-red-600 text-size-medium">
            {scheduleError()}
          </div>
        </Show>

        <Show when={isCreatingSchedule()}>
          <div class="mb-4 rounded-md border border-blue-200 bg-blue-50 p-3">
            <form
              onSubmit={(event) => {
                event.preventDefault();
                void handleCreateSchedule();
              }}
              class="space-y-3"
            >
              <div class="grid grid-cols-1 gap-3 min-[48rem]:grid-cols-2">
                <div>
                  <label
                    for="schedule-workflow"
                    class="mb-1 block font-medium text-neutral-700 text-size-small"
                  >
                    Workflow
                  </label>
                  <select
                    id="schedule-workflow"
                    value={newScheduleDocumentId()}
                    onChange={(e) => setNewScheduleDocumentId(e.currentTarget.value)}
                    required
                    class="focus-ring w-full rounded-md border border-neutral-100 px-3 py-1.5 text-size-medium max-md:h-11 max-md:py-0"
                  >
                    <option value="" disabled>
                      {availableWorkflows().length > 0
                        ? "Select workflow"
                        : "No workflow documents available"}
                    </option>
                    <For each={availableWorkflows()}>
                      {(workflow) => (
                        <option value={workflow.id}>{workflow.title}</option>
                      )}
                    </For>
                  </select>
                </div>
                <div>
                  <label
                    for="schedule-cron"
                    class="mb-1 block font-medium text-neutral-700 text-size-small"
                  >
                    Cron Expression
                  </label>
                  <input
                    id="schedule-cron"
                    value={newScheduleCron()}
                    onInput={(e) => setNewScheduleCron(e.currentTarget.value)}
                    type="text"
                    required
                    placeholder="e.g. 0 6 * * 1"
                    class="focus-ring w-full rounded-md border border-neutral-100 px-3 py-1.5 font-mono text-size-medium max-md:h-11 max-md:py-0"
                  />
                  <p class="mt-0.5 text-neutral-500 text-size-small">
                    minute hour day month weekday
                  </p>
                </div>
                <div>
                  <label
                    for="schedule-timezone"
                    class="mb-1 block font-medium text-neutral-700 text-size-small"
                  >
                    Timezone <span class="font-normal text-neutral-400">(optional)</span>
                  </label>
                  <input
                    id="schedule-timezone"
                    value={newScheduleTimezone()}
                    onInput={(e) => setNewScheduleTimezone(e.currentTarget.value)}
                    type="text"
                    placeholder="e.g. Europe/Berlin"
                    class="focus-ring w-full rounded-md border border-neutral-100 px-3 py-1.5 text-size-medium max-md:h-11 max-md:py-0"
                  />
                </div>
              </div>
              <div class="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setIsCreatingSchedule(false);
                    setScheduleError(null);
                  }}
                  class="button-ghost"
                >
                  Cancel
                </button>
                <Button
                  type="submit"
                  disabled={isSubmittingSchedule() || !newScheduleDocumentId()}
                  text={isSubmittingSchedule() ? "Creating..." : "Create Schedule"}
                />
              </div>
            </form>
          </div>
        </Show>

        <Show when={isLoadingSchedules()}>
          <div class="py-6 text-center text-neutral-500 text-size-medium">
            Loading schedules...
          </div>
        </Show>
        <Show
          when={
            !isLoadingSchedules() && schedules().length === 0 && !isCreatingSchedule()
          }
        >
          <div class="py-6 text-center text-neutral-500 text-size-medium">
            No scheduled workflows
          </div>
        </Show>
        <Show when={!isLoadingSchedules() && schedules().length > 0}>
          <div class="overflow-x-auto rounded-md border border-neutral-100 max-md:hidden">
            <table class="min-w-full text-size-medium">
              <thead class="bg-neutral-50">
                <tr>
                  <th class="px-4 py-2.5 text-left font-medium text-neutral-500 text-size-small uppercase tracking-wide">
                    Workflow
                  </th>
                  <th class="px-4 py-2.5 text-left font-medium text-neutral-500 text-size-small uppercase tracking-wide">
                    Schedule
                  </th>
                  <th class="px-4 py-2.5 text-left font-medium text-neutral-500 text-size-small uppercase tracking-wide">
                    Next Run
                  </th>
                  <th class="px-4 py-2.5 text-left font-medium text-neutral-500 text-size-small uppercase tracking-wide">
                    Last Run
                  </th>
                  <th class="px-4 py-2.5 text-right font-medium text-neutral-500 text-size-small uppercase tracking-wide">
                    Actions
                  </th>
                </tr>
              </thead>
              <tbody class="divide-y divide-neutral-100">
                <For each={schedules()}>
                  {(schedule) => (
                    <tr class="hover:bg-neutral-50">
                      <td class="px-4 py-2.5">
                        <div class="flex items-center gap-2">
                          <span
                            class="h-2 w-2 shrink-0 rounded-full"
                            classList={{
                              "bg-green-500": schedule.enabled,
                              "bg-neutral-300": !schedule.enabled,
                            }}
                          />
                          <span class="font-medium text-neutral-900">
                            {workflowName(schedule.documentId)}
                          </span>
                        </div>
                      </td>
                      <td class="whitespace-nowrap px-4 py-2.5">
                        <code class="rounded-sm bg-neutral-100 px-1.5 py-0.5 font-mono text-size-small">
                          {schedule.cronExpression}
                        </code>
                        <Show when={schedule.timezone}>
                          <span class="ml-1 text-neutral-400 text-size-small">
                            {schedule.timezone}
                          </span>
                        </Show>
                      </td>
                      <td class="whitespace-nowrap px-4 py-2.5 text-neutral-500">
                        {schedule.enabled && schedule.nextRunAt
                          ? formatDateTime(schedule.nextRunAt, lang)
                          : "—"}
                      </td>
                      <td class="whitespace-nowrap px-4 py-2.5 text-neutral-500">
                        {schedule.lastRunAt
                          ? formatDateTime(schedule.lastRunAt, lang)
                          : "—"}
                      </td>
                      <td class="space-x-2 whitespace-nowrap px-4 py-2.5 text-right">
                        <button
                          type="button"
                          onClick={() => void handleToggleSchedule(schedule)}
                          class="button-link text-ui-sm"
                        >
                          {schedule.enabled ? "Disable" : "Enable"}
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleDeleteSchedule(schedule.id)}
                          class="button-link button-link-danger text-ui-sm"
                        >
                          Delete
                        </button>
                      </td>
                    </tr>
                  )}
                </For>
              </tbody>
            </table>
          </div>
          <ul class="space-y-3 md:hidden">
            <For each={schedules()}>
              {(schedule) => (
                <li class="rounded-lg border border-neutral-100 p-4">
                  <div class="flex items-center gap-2">
                    <span
                      class="h-2 w-2 shrink-0 rounded-full"
                      classList={{
                        "bg-green-500": schedule.enabled,
                        "bg-neutral-300": !schedule.enabled,
                      }}
                    />
                    <span class="min-w-0 font-medium text-neutral-900">
                      {workflowName(schedule.documentId)}
                    </span>
                  </div>
                  <div class="mt-2 flex flex-wrap items-center gap-1.5">
                    <code class="rounded-sm bg-neutral-100 px-1.5 py-0.5 font-mono text-size-small">
                      {schedule.cronExpression}
                    </code>
                    <Show when={schedule.timezone}>
                      <span class="text-neutral-400 text-size-small">
                        {schedule.timezone}
                      </span>
                    </Show>
                  </div>
                  <dl class="mt-3 grid grid-cols-2 gap-3 text-size-small">
                    <div>
                      <dt class="text-neutral-500">Next run</dt>
                      <dd class="mt-0.5">
                        {schedule.enabled && schedule.nextRunAt
                          ? formatDateTime(schedule.nextRunAt, lang)
                          : "—"}
                      </dd>
                    </div>
                    <div>
                      <dt class="text-neutral-500">Last run</dt>
                      <dd class="mt-0.5">
                        {schedule.lastRunAt
                          ? formatDateTime(schedule.lastRunAt, lang)
                          : "—"}
                      </dd>
                    </div>
                  </dl>
                  <div class="mt-4 flex items-center justify-end gap-4 border-neutral-100 border-t pt-3">
                    <button
                      type="button"
                      onClick={() => void handleToggleSchedule(schedule)}
                      class="button-link text-ui-sm"
                    >
                      {schedule.enabled ? "Disable" : "Enable"}
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleDeleteSchedule(schedule.id)}
                      class="button-link button-link-danger text-ui-sm"
                    >
                      Delete
                    </button>
                  </div>
                </li>
              )}
            </For>
          </ul>
        </Show>
      </SettingsSection>

      <SettingsSection
        id="workflow-runs"
        title="Recent Workflow Runs"
        description="The latest runs across all workflows in this space."
        icon="refresh"
        actions={
          <button
            type="button"
            onClick={() => refreshWorkflowRuns()}
            disabled={isLoadingWorkflowRuns()}
            class="button-link text-ui-sm disabled:opacity-50"
          >
            {isLoadingWorkflowRuns() ? "Refreshing..." : "Refresh"}
          </button>
        }
      >
        <Show when={workflowRunsQueryError()}>
          <div class="mb-3 rounded-sm border border-red-200 bg-red-50 p-2 text-red-600 text-size-medium">
            {workflowRunsQueryError()?.message ?? "Failed to load workflow runs"}
          </div>
        </Show>

        <Show when={isLoadingWorkflowRuns() && workflowRuns().length === 0}>
          <div class="py-6 text-center text-neutral-500 text-size-medium">
            Loading runs...
          </div>
        </Show>
        <Show when={!isLoadingWorkflowRuns() && workflowRuns().length === 0}>
          <div class="py-6 text-center text-neutral-500 text-size-medium">
            No workflow runs yet
          </div>
        </Show>
        <Show when={workflowRuns().length > 0}>
          <div class="overflow-x-auto rounded-md border border-neutral-100 max-md:hidden">
            <table class="min-w-full text-size-medium">
              <thead class="bg-neutral-50">
                <tr>
                  <th class="px-4 py-2.5 text-left font-medium text-neutral-500 text-size-small uppercase tracking-wide">
                    Status
                  </th>
                  <th class="px-4 py-2.5 text-left font-medium text-neutral-500 text-size-small uppercase tracking-wide">
                    Workflow
                  </th>
                  <th class="px-4 py-2.5 text-left font-medium text-neutral-500 text-size-small uppercase tracking-wide">
                    Started
                  </th>
                  <th class="px-4 py-2.5 text-left font-medium text-neutral-500 text-size-small uppercase tracking-wide">
                    Finished
                  </th>
                </tr>
              </thead>
              <tbody class="divide-y divide-neutral-100">
                <For each={workflowRuns()}>
                  {(run) => (
                    <tr
                      class="cursor-pointer hover:bg-neutral-50"
                      onClick={() => goToWorkflowRun(run)}
                    >
                      <td class="whitespace-nowrap px-4 py-2.5">
                        <span
                          class={`rounded-sm px-1.5 py-0.5 text-size-small ${statusClasses(run.status)}`}
                        >
                          {run.status}
                        </span>
                      </td>
                      <td class="px-4 py-2.5 font-medium text-neutral-900">
                        {run.documentTitle}
                      </td>
                      <td class="whitespace-nowrap px-4 py-2.5 text-neutral-500">
                        {run.startedAt ? formatDateTime(run.startedAt, lang) : "—"}
                      </td>
                      <td class="whitespace-nowrap px-4 py-2.5 text-neutral-500">
                        {run.finishedAt ? formatDateTime(run.finishedAt, lang) : "—"}
                      </td>
                    </tr>
                  )}
                </For>
              </tbody>
            </table>
          </div>
          <div class="space-y-3 md:hidden">
            <For each={workflowRuns()}>
              {(run) => (
                <button
                  type="button"
                  class="block w-full rounded-lg border border-neutral-100 p-4 text-left active:bg-neutral-50"
                  onClick={() => goToWorkflowRun(run)}
                >
                  <div class="flex items-start justify-between gap-3">
                    <span class="min-w-0 font-medium text-neutral-900">
                      {run.documentTitle}
                    </span>
                    <span
                      class={`shrink-0 rounded-sm px-1.5 py-0.5 text-size-small ${statusClasses(run.status)}`}
                    >
                      {run.status}
                    </span>
                  </div>
                  <p class="mt-2 text-neutral-500 text-size-small">
                    Started {run.startedAt ? formatDateTime(run.startedAt, lang) : "—"}
                  </p>
                  <Show when={run.finishedAt}>
                    <p class="mt-1 text-neutral-500 text-size-small">
                      Finished {formatDateTime(run.finishedAt!, lang)}
                    </p>
                  </Show>
                </button>
              )}
            </For>
          </div>
        </Show>
        <Show when={hasMoreWorkflowRuns()}>
          <div class="mt-3 flex justify-center pt-3">
            <button
              type="button"
              onClick={() => fetchNextWorkflowRunsPage()}
              disabled={isFetchingNextWorkflowRunsPage()}
              class="rounded-md border border-neutral-100 px-4 py-1.5 text-size-small hover:border-primary-300 hover:text-primary-600 disabled:opacity-50"
            >
              {isFetchingNextWorkflowRunsPage() ? "Loading…" : "Load more"}
            </button>
          </div>
        </Show>
      </SettingsSection>
    </>
  );
}
