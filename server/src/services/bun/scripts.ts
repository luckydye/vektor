import type { RunScript } from "@vektorapp/agent";
import { getNativeExec } from "./native.ts";

/** Runs a script on a thread of its own. */
export const runNativeScript: RunScript = async (script, host, signal) => {
  const native = await getNativeExec();
  signal.throwIfAborted();

  let id = 0;
  let ended = false;
  const { promise, resolve, reject } = Promise.withResolvers<unknown>();

  async function answer(callId: string, name: string, args: unknown[]) {
    try {
      const value = await host.call(name, args);
      if (ended) return;
      if (value instanceof Uint8Array) {
        const { buffer, byteOffset, byteLength } = value;
        native.vmResolveBytes(id, callId, Buffer.from(buffer, byteOffset, byteLength));
      } else {
        native.vmResolve(id, callId, value ?? null);
      }
    } catch (error) {
      if (ended) return;
      native.vmReject(id, callId, error instanceof Error ? error.message : String(error));
    }
  }

  const cancel = () => reject(signal.reason);
  signal.addEventListener("abort", cancel, { once: true });
  id = native.vmCreate(
    script.prelude,
    script.code,
    script.input,
    null,
    ({ type, callId = "", name = "", args = [], bytes, message = "", output }) => {
      if (ended) return;
      if (type === "log") host.log(message);
      else if (type === "call")
        void answer(callId, name, bytes ? [...args, bytes] : args);
      else if (type === "done") resolve(output);
      else reject(new Error(message));
    },
  );
  try {
    return await promise;
  } finally {
    ended = true;
    signal.removeEventListener("abort", cancel);
    native.vmDestroy(id);
  }
};
