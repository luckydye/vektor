export type WorkflowStepCache = Record<string, Record<string, unknown>>;

export type WorkflowResumeState = {
  inputs: Record<string, unknown>;
  steps: WorkflowStepCache;
};
