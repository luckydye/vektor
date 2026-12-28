/* tslint:disable */
/* eslint-disable */

export class JobEngine {
    free(): void;
    [Symbol.dispose](): void;
    /**
     * `null` when there is no such run or the token is not its own.
     */
    answer(run_id: string, token: string, name: string, args: any): Promise<any>;
    constructor(settings: any);
    /**
     * Runs something on a runner that is not a job; `source.inputs` is the request to send.
     */
    runRemote(source: any, ask: Function, tell: Function): RunControl;
    runWorkflow(source: any, resume: any, ask: Function, tell: Function): RunControl;
    run(source: any, ask: Function, tell: Function): RunControl;
    stats(): any;
}

export class RunControl {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    cancel(): void;
    touch(): void;
}

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __getrandom_v03_custom: (a: number, b: number) => number;
    readonly __wbg_jobengine_free: (a: number, b: number) => void;
    readonly __wbg_runcontrol_free: (a: number, b: number) => void;
    readonly jobengine_answer: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number) => number;
    readonly jobengine_new: (a: number, b: number) => void;
    readonly jobengine_run: (a: number, b: number, c: number, d: number, e: number) => void;
    readonly jobengine_runRemote: (a: number, b: number, c: number, d: number, e: number) => void;
    readonly jobengine_runWorkflow: (a: number, b: number, c: number, d: number, e: number, f: number) => void;
    readonly jobengine_stats: (a: number, b: number) => void;
    readonly runcontrol_cancel: (a: number) => void;
    readonly runcontrol_touch: (a: number) => void;
    readonly __wasm_bindgen_func_elem_1142: (a: number, b: number, c: number, d: number) => void;
    readonly __wasm_bindgen_func_elem_491: (a: number, b: number, c: number, d: number) => void;
    readonly __wbindgen_export: (a: number, b: number) => number;
    readonly __wbindgen_export2: (a: number, b: number, c: number, d: number) => number;
    readonly __wbindgen_export3: (a: number) => void;
    readonly __wbindgen_export4: (a: number, b: number) => void;
    readonly __wbindgen_add_to_stack_pointer: (a: number) => number;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;
