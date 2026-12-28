import { randomFillSync } from "node:crypto";
import type { RunScript } from "@vektorapp/agent";
import type { JsModule } from "#services/services.ts";
import { attempt } from "./answer.ts";

type Question = (address: number, length: number) => bigint;

interface Exports {
  memory: WebAssembly.Memory;
  allocate(length: number): number;
  release(address: number, length: number): void;
  start: Question;
  answer: Question;
  abort: Question;
  job_prelude: Question;
  compute: Question;
  parse_module: Question;
}

type ScriptEvent =
  | { type: "log"; message: string }
  | { type: "call"; callId: string; name: string; args: unknown[] }
  | { type: "done"; output: unknown }
  | { type: "error"; message: string };

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** The JavaScript engine with memory of its own, which ends with it. Bytes go through as envelopes. */
export class ExecEngine {
  readonly exports: Exports;

  /** Loads the engine only here, because all that a Worker imports up front counts against its startup limit. */
  static async open(): Promise<ExecEngine> {
    const { default: execModule } = await import("./wasm/exec.wasm");
    return new ExecEngine(execModule);
  }

  constructor(execModule: WebAssembly.Module) {
    const { exports } = new WebAssembly.Instance(execModule, {
      env: {
        now: () => Date.now(),
        random: (address: number, length: number) => {
          randomFillSync(new Uint8Array(this.exports.memory.buffer, address, length));
        },
      },
    });
    this.exports = exports as unknown as Exports;
  }

  ask(
    question: Exclude<keyof Exports, "memory" | "allocate" | "release">,
    input: unknown,
  ) {
    const { memory, allocate, release } = this.exports;
    const text = encoder.encode(JSON.stringify(input));
    const address = allocate(text.length);
    new Uint8Array(memory.buffer, address, text.length).set(text);
    const answer = this.exports[question](address, text.length);
    const at = Number(answer >> 32n);
    const length = Number(answer & 0xffff_ffffn);
    const json = decoder.decode(new Uint8Array(memory.buffer, at, length));
    release(at, length);
    return JSON.parse(json);
  }

  parseModule(source: string): JsModule | { error: string } {
    return this.ask("parse_module", source);
  }

  jobPrelude(globals: string): string {
    return this.ask("job_prelude", globals);
  }

  /** Calls a function of the engine that only computes. */
  compute(name: string, args: unknown[]): unknown {
    const { value, error } = this.ask("compute", { name, args });
    if (error !== undefined) throw new Error(error);
    return value;
  }

  readonly run: RunScript = ({ prelude, code, input }, host, signal) => {
    signal.throwIfAborted();
    const { promise, resolve, reject } = Promise.withResolvers<unknown>();
    let ended = false;

    const happened = (events: ScriptEvent[]) => {
      for (const event of events) {
        if (event.type === "log") host.log(event.message);
        else if (event.type === "call") void answer(event.callId, event.name, event.args);
        else {
          ended = true;
          if (event.type === "done") resolve(event.output);
          else reject(new Error(event.message));
        }
      }
    };

    /** A crash of the engine can only be reported by ending the script. */
    const advance = (question: "start" | "answer" | "abort", input: unknown) => {
      try {
        happened(this.ask(question, input));
      } catch (error) {
        ended = true;
        reject(new Error("The script's sandbox crashed", { cause: error }));
      }
    };

    async function answer(callId: string, name: string, args: unknown[]) {
      const outcome = await attempt(() => host.call(name, args));
      if (!ended) advance("answer", { callId, ...outcome });
    }

    const cancel = () => {
      if (!ended) advance("abort", String(signal.reason?.message ?? signal.reason));
    };
    signal.addEventListener("abort", cancel, { once: true });
    advance("start", { prelude, code, inputs: input });
    return promise.finally(() => signal.removeEventListener("abort", cancel));
  };
}
