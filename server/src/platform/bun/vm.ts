import type { CapabilityTable, JobExecution } from "#jobs/runtime/types.ts";
import type { VmEvent } from "#native/exec/index.d.ts";
import { getNativeExec } from "./native.ts";

/**
 * Runs one script in the Boa VM with the capabilities the caller grants. Guest
 * code runs on its own OS thread; this only translates its events into
 * capability calls and back, with no polling loop.
 */
export function runScriptVm(options: {
  /** Globals available before the script; see `PRELUDE`. */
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
          // The VM rejects in-flight calls and lets the script unwind, so the
          // terminal error event still arrives and settles this promise.
          if (vmId !== null) native.vmDestroy(vmId);
        };

        const onEvent = (event: VmEvent) => {
          switch (event.type) {
            case "log":
              onLog(event.message ?? "");
              // A guest log is observable proof of progress, so it renews the
              // inactivity timeout even if the next host call takes a while.
              if (vmId !== null) native.vmTouch(vmId);
              return;

            case "call": {
              const { callId, name } = event;
              if (!callId || !name) return;
              const capability = capabilities[name];
              if (!capability) {
                // Deny by default: a capability the host did not grant.
                if (vmId !== null) {
                  native.vmReject(vmId, callId, `"${name}" is not available`);
                }
                return;
              }
              // Capabilities may be sync or async; normalize to a promise so a
              // synchronous throw becomes a rejection in the guest too.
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

        // An abort that arrives before the VM is created still has to land.
        if (signal?.aborted) onAbort();
        else signal?.addEventListener("abort", onAbort, { once: true });
      }),
  );
  return { result, touch: () => touch() };
}
