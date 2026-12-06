import type { CapabilityTable, JobExecution } from "#jobs/runtime/types.ts";
import type { VmEvent } from "#native/exec/index.d.ts";
import { getNativeExec } from "./native.ts";

export function runScriptVm(options: {
  prelude: string;
  script: string;
  inputs: Record<string, unknown>;
  capabilities: CapabilityTable;
  onLog: (message: string) => void;
  timeoutMs?: number;
  signal?: AbortSignal;
}): JobExecution {
  const { prelude, script, inputs, capabilities, onLog, timeoutMs, signal } = options;
  let touch = () => {};
  const result = getNativeExec().then(
    (native) =>
      new Promise<Record<string, unknown>>((resolve, reject) => {
        let vmId: number | null = null;
        let settled = false;

        const finish = (outcome: () => void) => {
          if (settled) return;
          settled = true;
          signal?.removeEventListener("abort", onAbort);
          outcome();
        };

        const onAbort = () => {
          if (vmId !== null) native.vmDestroy(vmId);
        };

        const onEvent = (event: VmEvent) => {
          switch (event.type) {
            case "log":
              onLog(event.message ?? "");
              if (vmId !== null) native.vmTouch(vmId);
              return;

            case "call": {
              const { callId, name } = event;
              if (!callId || !name) return;
              const capability = capabilities[name];
              if (!capability) {
                if (vmId !== null) {
                  native.vmReject(vmId, callId, `"${name}" is not available`);
                }
                return;
              }
              void (async () => {
                try {
                  const args = (event.args ?? []) as never[];
                  const value = await capability(...args);
                  if (vmId !== null) native.vmResolve(vmId, callId, value ?? null);
                } catch (error) {
                  const message = error instanceof Error ? error.message : String(error);
                  if (vmId !== null) native.vmReject(vmId, callId, message);
                }
              })();
              return;
            }

            case "done":
              finish(() => resolve((event.output ?? {}) as Record<string, unknown>));
              return;

            case "error":
              finish(() => reject(new Error(event.message ?? "script failed")));
              return;
          }
        };

        try {
          vmId = native.vmCreate(prelude, script, inputs, { timeoutMs }, onEvent);
          touch = () => {
            if (vmId !== null && !settled) native.vmTouch(vmId);
          };
        } catch (error) {
          finish(() => reject(error instanceof Error ? error : new Error(String(error))));
          return;
        }

        if (signal?.aborted) onAbort();
        else signal?.addEventListener("abort", onAbort, { once: true });
      }),
  );
  return { result, touch: () => touch() };
}
